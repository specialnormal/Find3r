//! AVFoundation. It works through the run loop of its thread, which `rest` turns.
use super::mac_object::{Owned, file_url};
use crate::viewer::{Act, FILM_EDGE, Refusal};
use objc::{class, msg_send, rc::autoreleasepool, runtime::Object, sel, sel_impl};
use std::{
    ffi::c_void,
    path::Path,
    ptr::null_mut,
    time::{Duration, Instant},
};

/// How long the system may think about a file before it counts as unreadable.
const PATIENCE: Duration = Duration::from_secs(8);

type Id = *mut Object;
#[repr(C)]
#[derive(Clone, Copy)]
struct Time {
    value: i64,
    scale: i32,
    flag: u32,
    epoch: i64,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct Size {
    width: f64,
    height: f64,
}
#[repr(C)]
#[derive(Clone, Copy, PartialEq)]
struct Turn {
    a: f64,
    b: f64,
    c: f64,
    d: f64,
    x: f64,
    y: f64,
}
#[link(name = "AVFoundation", kind = "framework")]
unsafe extern "C" {
    static AVMediaTypeVideo: Id;
    static AVURLAssetReferenceRestrictionsKey: Id;
}
#[link(name = "CoreMedia", kind = "framework")]
unsafe extern "C" {
    fn CMTimeGetSeconds(time: Time) -> f64;
    fn CMTimeMakeWithSeconds(second: f64, scale: i32) -> Time;
}
#[link(name = "QuartzCore", kind = "framework")]
unsafe extern "C" {
    fn CACurrentMediaTime() -> f64;
}
#[link(name = "CoreVideo", kind = "framework")]
unsafe extern "C" {
    static kCVPixelBufferPixelFormatTypeKey: Id;
    static kCVPixelBufferWidthKey: Id;
    static kCVPixelBufferHeightKey: Id;
    fn CVPixelBufferLockBaseAddress(buffer: *mut c_void, flag: u64) -> i32;
    fn CVPixelBufferUnlockBaseAddress(buffer: *mut c_void, flag: u64) -> i32;
    fn CVPixelBufferGetBaseAddress(buffer: *mut c_void) -> *const u8;
    fn CVPixelBufferGetBytesPerRow(buffer: *mut c_void) -> usize;
    fn CVPixelBufferGetWidth(buffer: *mut c_void) -> usize;
    fn CVPixelBufferGetHeight(buffer: *mut c_void) -> usize;
    fn CVPixelBufferRelease(buffer: *mut c_void);
}
#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    static kCFRunLoopDefaultMode: Id;
    fn CFRunLoopRunInMode(mode: Id, second: f64, once: bool) -> i32;
}
/// `kCVPixelFormatType_32BGRA`
const BLUE_FIRST: u32 = u32::from_be_bytes(*b"BGRA");
/// `AVAssetReferenceRestrictionForbidAll`: a file must not make this app open another one or an address.
const FORBID_ALL: u64 = 0xffff;
const READ_ONLY: u64 = 1;
const READY: isize = 1;
const FAILED: isize = 2;

/// Lets the system work for a moment.
pub fn rest(time: Duration) {
    let end = Instant::now() + time;
    // SAFETY: turns the run loop of this very thread.
    unsafe { CFRunLoopRunInMode(kCFRunLoopDefaultMode, time.as_secs_f64(), false) };
    // A run loop with nothing to wait for comes back at once.
    std::thread::sleep(end.saturating_duration_since(Instant::now()));
}

// SAFETY, for the rest of this file: every object is one that the system just made or that `Film` owns, all calls come
// from the one thread that opened the file, and the types are those of the headers.

/// A sound or a video that is open.
pub struct Film {
    player: Owned,
    item: Owned,
    output: Option<Owned>,
    length: f64,
}

fn number(value: u64) -> Id {
    unsafe { msg_send![class!(NSNumber), numberWithUnsignedLongLong: value] }
}
/// The size that a picture is asked for: upright, even, and no longer or wider than allowed.
fn fit(size: Size) -> Option<[u64; 2]> {
    let (width, height) = (size.width.abs(), size.height.abs());
    let scale = (f64::from(FILM_EDGE) / width.max(height)).min(1.);
    let side = |length: f64| ((length * scale / 2.).round() as u64 * 2).max(2);
    (width >= 1. && height >= 1.).then(|| [side(width), side(height)])
}
/// What gives the pictures of a track, and what turns them upright if they are stored in another way.
unsafe fn picture(asset: Id, track: Id) -> Option<(Owned, Id)> {
    unsafe {
        let turn: Turn = msg_send![track, preferredTransform];
        let mut size: Size = msg_send![track, naturalSize];
        let upright = [turn.a, turn.b, turn.c, turn.d] == [1., 0., 0., 1.];
        let mut arrange = null_mut();
        if !upright {
            arrange = msg_send![class!(AVVideoComposition),
                videoCompositionWithPropertiesOfAsset: asset];
            size = msg_send![arrange, renderSize];
        }
        let [width, height] = fit(size)?;
        let attribute: Id = msg_send![class!(NSMutableDictionary), dictionary];
        for (key, value) in [
            (kCVPixelBufferPixelFormatTypeKey, u64::from(BLUE_FIRST)),
            (kCVPixelBufferWidthKey, width),
            (kCVPixelBufferHeightKey, height),
        ] {
            let _: () = msg_send![attribute, setObject: number(value) forKey: key];
        }
        let output: Id = msg_send![class!(AVPlayerItemVideoOutput), alloc];
        let output: Id = msg_send![output, initWithPixelBufferAttributes: attribute];
        Some((Owned::new(output)?, arrange))
    }
}

impl Film {
    pub fn open(path: &Path) -> Result<Self, Refusal> {
        let own = autoreleasepool(|| unsafe {
            let url = file_url(path)?;
            let option: Id = msg_send![class!(NSDictionary),
                dictionaryWithObject: number(FORBID_ALL) forKey: AVURLAssetReferenceRestrictionsKey];
            let asset: Id = msg_send![class!(AVURLAsset), URLAssetWithURL: url options: option];
            let item: Id = msg_send![class!(AVPlayerItem), alloc];
            let item = Owned::new(msg_send![item, initWithAsset: asset])?;
            // Read here and now: the file is a local copy.
            let track: Id = msg_send![asset, tracksWithMediaType: AVMediaTypeVideo];
            let track: Id = msg_send![track, firstObject];
            let known: bool = !track.is_null() && msg_send![track, isDecodable];
            let mut output = None;
            if known && let Some((own, arrange)) = picture(asset, track) {
                if !arrange.is_null() {
                    let _: () = msg_send![item.0, setVideoComposition: arrange];
                }
                let _: () = msg_send![item.0, addOutput: own.0];
                output = Some(own);
            }
            let player: Id = msg_send![class!(AVPlayer), alloc];
            let player = Owned::new(msg_send![player, initWithPlayerItem: item.0])?;
            let _: () = msg_send![player.0, setAutomaticallyWaitsToMinimizeStalling: false];
            Some(Self {
                player,
                item,
                output,
                length: 0.,
            })
        });
        let mut own = own.ok_or(Refusal::Unreadable)?;
        let end = Instant::now() + PATIENCE;
        loop {
            match unsafe { msg_send![own.item.0, status] } {
                READY => break,
                FAILED => return Err(Refusal::Unreadable),
                _ if Instant::now() > end => return Err(Refusal::Unreadable),
                _ => autoreleasepool(|| rest(Duration::from_millis(5))),
            }
        }
        let length = unsafe { CMTimeGetSeconds(msg_send![own.item.0, duration]) };
        // Unknown for a stream without an end.
        own.length = if length.is_finite() {
            length.max(0.)
        } else {
            0.
        };
        Ok(own)
    }
    pub fn length(&self) -> f64 {
        self.length
    }
    pub fn pictured(&self) -> bool {
        self.output.is_some()
    }
    /// The second it is at, and whether it goes on.
    pub fn now(&self) -> (f64, bool) {
        let (at, rate): (f64, f32) = unsafe {
            (
                CMTimeGetSeconds(msg_send![self.player.0, currentTime]),
                msg_send![self.player.0, rate],
            )
        };
        (if at.is_finite() { at.max(0.) } else { 0. }, rate > 0.)
    }
    pub fn act(&mut self, act: &Act) {
        autoreleasepool(|| unsafe {
            match act {
                Act::Play => {
                    // From its end it begins again.
                    if self.length > 0. && self.now().0 >= self.length - 0.05 {
                        self.seek(0.);
                    }
                    msg_send![self.player.0, play]
                }
                Act::Pause => msg_send![self.player.0, pause],
                Act::Seek(at) => self.seek(*at),
                Act::Mute(on) => msg_send![self.player.0, setMuted: *on],
            }
        })
    }
    fn seek(&self, at: f64) {
        unsafe {
            let (at, exact) = (
                CMTimeMakeWithSeconds(at, 600),
                CMTimeMakeWithSeconds(0., 600),
            );
            msg_send![self.player.0, seekToTime: at toleranceBefore: exact toleranceAfter: exact]
        }
    }
    /// The picture of this moment, unless it was given already.
    pub fn picture(&mut self) -> Option<(u32, u32, Vec<u8>)> {
        let output = self.output.as_ref()?;
        autoreleasepool(|| unsafe {
            let at: Time = msg_send![output.0, itemTimeForHostTime: CACurrentMediaTime()];
            let new: bool = msg_send![output.0, hasNewPixelBufferForItemTime: at];
            if !new {
                return None;
            }
            let buffer: *mut c_void = msg_send![output.0,
                copyPixelBufferForItemTime: at itemTimeForDisplay: null_mut::<Time>()];
            if buffer.is_null() {
                return None;
            }
            let picture = read(buffer);
            CVPixelBufferRelease(buffer);
            picture
        })
    }
}
/// Copies a picture row by row, since each may be followed by unused bytes.
unsafe fn read(buffer: *mut c_void) -> Option<(u32, u32, Vec<u8>)> {
    unsafe {
        if CVPixelBufferLockBaseAddress(buffer, READ_ONLY) != 0 {
            return None;
        }
        let base = CVPixelBufferGetBaseAddress(buffer);
        let (width, height) = (
            CVPixelBufferGetWidth(buffer),
            CVPixelBufferGetHeight(buffer),
        );
        let (line, row) = (width * 4, CVPixelBufferGetBytesPerRow(buffer));
        let mut byte = Vec::with_capacity(line * height);
        if !base.is_null() && line <= row {
            for at in 0..height {
                byte.extend_from_slice(std::slice::from_raw_parts(base.add(at * row), line));
            }
        }
        CVPixelBufferUnlockBaseAddress(buffer, READ_ONLY);
        (!byte.is_empty()).then_some((width as u32, height as u32, byte))
    }
}
