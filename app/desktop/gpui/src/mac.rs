//! What GPUI 0.2.2 does not offer on macOS. The only unsafe code in the app.
use objc::{class, msg_send, runtime::Object, sel, sel_impl};

/// Moves the window with the current mouse press. GPUI's own call is empty on macOS,
/// and the system only drags by its 28 pt strip, not by a whole unified toolbar.
pub fn drag_window() {
    // SAFETY: runs on the main thread from a GPUI mouse handler. Each object is owned
    // by AppKit for the length of the call, and messaging nil is defined.
    unsafe {
        let app: *mut Object = msg_send![class!(NSApplication), sharedApplication];
        let event: *mut Object = msg_send![app, currentEvent];
        let window: *mut Object = msg_send![event, window];
        if !window.is_null() {
            let _: () = msg_send![window, performWindowDragWithEvent: event];
        }
    }
}

/// Writes a picture of the app's own window. macOS asks for a permission only to see other windows.
#[cfg(feature = "drive")]
pub fn capture(path: &std::path::Path) -> Result<(), String> {
    use std::ffi::{CString, c_char, c_void};
    #[repr(C)]
    struct Rect([f64; 4]);
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        static CGRectNull: Rect;
        fn CGWindowListCreateImage(area: Rect, list: u32, window: u32, image: u32) -> *mut c_void;
        fn CGImageRelease(image: *mut c_void);
    }
    #[link(name = "ImageIO", kind = "framework")]
    unsafe extern "C" {
        fn CGImageDestinationCreateWithURL(
            url: *mut Object,
            kind: *mut Object,
            count: usize,
            option: *const c_void,
        ) -> *mut c_void;
        fn CGImageDestinationAddImage(to: *mut c_void, image: *mut c_void, option: *const c_void);
        fn CGImageDestinationFinalize(to: *mut c_void) -> bool;
        fn CFRelease(object: *mut c_void);
    }
    const ONE_WINDOW: u32 = 1 << 3;
    const NO_SHADOW: u32 = 1;
    let path =
        CString::new(path.to_string_lossy().as_bytes()).map_err(|error| error.to_string())?;
    // SAFETY: runs on the main thread. Every created object is released once, and null is checked before use.
    unsafe {
        let text = |value: *const c_char| -> *mut Object {
            msg_send![class!(NSString), stringWithUTF8String: value]
        };
        let app: *mut Object = msg_send![class!(NSApplication), sharedApplication];
        let list: *mut Object = msg_send![app, windows];
        let window: *mut Object = msg_send![list, firstObject];
        let number: isize = msg_send![window, windowNumber];
        let id = u32::try_from(number).map_err(|_| "the window is not on screen")?;
        let image = CGWindowListCreateImage(
            std::ptr::read(&raw const CGRectNull),
            ONE_WINDOW,
            id,
            NO_SHADOW,
        );
        if image.is_null() {
            return Err("macOS gave no picture".into());
        }
        let url: *mut Object = msg_send![class!(NSURL), fileURLWithPath: text(path.as_ptr())];
        let to =
            CGImageDestinationCreateWithURL(url, text(c"public.png".as_ptr()), 1, std::ptr::null());
        let written = !to.is_null() && {
            CGImageDestinationAddImage(to, image, std::ptr::null());
            let written = CGImageDestinationFinalize(to);
            CFRelease(to);
            written
        };
        CGImageRelease(image);
        if written {
            Ok(())
        } else {
            Err("the picture could not be written".into())
        }
    }
}
