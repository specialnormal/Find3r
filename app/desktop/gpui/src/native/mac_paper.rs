//! PDFKit, which also draws the fields of a form. Core Graphics alone leaves them out.
use crate::viewer::Refusal;
use objc::{class, msg_send, rc::autoreleasepool, runtime::Object, sel, sel_impl};
use std::{ffi::c_void, os::unix::ffi::OsStrExt, path::Path};

#[repr(C)]
#[derive(Clone, Copy)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}
#[link(name = "PDFKit", kind = "framework")]
unsafe extern "C" {}
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
    fn CGColorSpaceRelease(space: *mut c_void);
    fn CGBitmapContextCreate(
        data: *mut c_void,
        width: usize,
        height: usize,
        bit: usize,
        row: usize,
        space: *mut c_void,
        info: u32,
    ) -> *mut c_void;
    fn CGContextRelease(context: *mut c_void);
    fn CGContextSetRGBFillColor(context: *mut c_void, red: f64, green: f64, blue: f64, alpha: f64);
    fn CGContextFillRect(context: *mut c_void, area: Rect);
    fn CGContextScaleCTM(context: *mut c_void, x: f64, y: f64);
}
/// Alpha first in a little-endian word, so blue comes first in memory.
const BLUE_FIRST: u32 = 2 | 2 << 12;
/// What a reader of the document sees of the page.
const CROP: isize = 1;

/// An open document. Stays on the thread that opened it.
pub struct Paper(*mut Object);

impl Paper {
    pub fn open(path: &Path) -> Result<Self, Refusal> {
        let byte = path.as_os_str().as_bytes();
        // SAFETY: each object is checked for null before it is used, and the document is owned from `alloc` on.
        autoreleasepool(|| unsafe {
            let manager: *mut Object = msg_send![class!(NSFileManager), defaultManager];
            let text: *mut Object = msg_send![manager,
                stringWithFileSystemRepresentation: byte.as_ptr() length: byte.len()];
            if text.is_null() {
                return Err(Refusal::Unreadable);
            }
            let url: *mut Object = msg_send![class!(NSURL), fileURLWithPath: text];
            let own: *mut Object = msg_send![class!(PDFDocument), alloc];
            let own: *mut Object = msg_send![own, initWithURL: url];
            if own.is_null() {
                return Err(Refusal::Unreadable);
            }
            let own = Self(own);
            let locked: bool = msg_send![own.0, isLocked];
            if locked {
                Err(Refusal::Locked)
            } else {
                Ok(own)
            }
        })
    }
    pub fn count(&self) -> usize {
        // SAFETY: the document lives as long as `self`.
        unsafe { msg_send![self.0, pageCount] }
    }
    fn page(&self, at: usize) -> Option<*mut Object> {
        if at >= self.count() {
            return None;
        }
        // SAFETY: the index was just checked. The document owns the page.
        let page: *mut Object = unsafe { msg_send![self.0, pageAtIndex: at] };
        (!page.is_null()).then_some(page)
    }
    /// Width and height as the page is shown, so after it was turned.
    pub fn size(&self, at: usize) -> Option<[f32; 2]> {
        autoreleasepool(|| {
            let page = self.page(at)?;
            // SAFETY: `page` is a page of the open document.
            let (area, turn): (Rect, isize) = unsafe {
                (
                    msg_send![page, boundsForBox: CROP],
                    msg_send![page, rotation],
                )
            };
            let (width, height) = (area.width as f32, area.height as f32);
            Some(if turn.rem_euclid(180) == 90 {
                [height, width]
            } else {
                [width, height]
            })
        })
    }
    pub fn draw(&self, at: usize, width: u32, height: u32) -> Option<(u32, u32, Vec<u8>)> {
        let [wide, high] = self.size(at)?;
        let mut byte = vec![0; width as usize * height as usize * 4];
        // SAFETY: the context writes into `byte`, which has the size it is told and outlives it.
        autoreleasepool(|| unsafe {
            let page = self.page(at)?;
            let space = CGColorSpaceCreateDeviceRGB();
            let context = CGBitmapContextCreate(
                byte.as_mut_ptr().cast(),
                width as usize,
                height as usize,
                8,
                width as usize * 4,
                space,
                BLUE_FIRST,
            );
            CGColorSpaceRelease(space);
            if context.is_null() {
                return None;
            }
            CGContextSetRGBFillColor(context, 1., 1., 1., 1.);
            let (width, height) = (f64::from(width), f64::from(height));
            let all = Rect {
                x: 0.,
                y: 0.,
                width,
                height,
            };
            CGContextFillRect(context, all);
            CGContextScaleCTM(context, width / f64::from(wide), height / f64::from(high));
            let _: () = msg_send![page, drawWithBox: CROP toContext: context];
            CGContextRelease(context);
            Some(())
        })?;
        Some((width, height, byte))
    }
}
impl Drop for Paper {
    fn drop(&mut self) {
        // SAFETY: `open` took ownership of it.
        unsafe {
            let _: () = msg_send![self.0, release];
        }
    }
}
