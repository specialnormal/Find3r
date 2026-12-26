//! The media engine of Windows. It works on threads of its own.
use crate::viewer::{Act, Ask, FILM_EDGE, Moment, Refusal};
use std::{
    ffi::c_void,
    path::Path,
    ptr::null,
    sync::mpsc::{Receiver, Sender, channel},
    time::Duration,
};
use windows::{
    Win32::{
        Foundation::{RECT, S_OK},
        Graphics::{
            Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM,
            Imaging::{
                CLSID_WICImagingFactory, GUID_WICPixelFormat32bppPBGRA, IWICBitmap,
                IWICImagingFactory, WICBitmapCacheOnDemand,
            },
        },
        Media::MediaFoundation::*,
        System::{
            Com::{
                CLSCTX_ALL, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance,
                CoInitializeEx,
            },
            LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW},
        },
    },
    core::{BSTR, HRESULT, HSTRING, IUnknown, Interface, PCSTR, PCWSTR, Result, implement, s, w},
};

/// How long the system may think about a file before it counts as unreadable.
const PATIENCE: Duration = Duration::from_secs(8);
/// What an engine without a sound device says about a file that has nothing but sound.
const NO_DEVICE: HRESULT = HRESULT(0xC00D_36FA_u32 as i32);

/// The next question. The system works on threads of its own. None when nobody will ask again.
pub fn listen(from: &Receiver<Ask>) -> Option<Ask> {
    from.recv().ok()
}
/// `listen` hears by itself.
pub fn wake() {}

#[implement(IMFMediaEngineNotify)]
struct Note(Sender<i32>);
impl IMFMediaEngineNotify_Impl for Note_Impl {
    fn EventNotify(&self, event: u32, _: usize, _: u32) -> Result<()> {
        let _ = self.0.send(event as i32);
        Ok(())
    }
}

/// The three functions that are needed before there is an object to ask. Windows N has no such library, and an app that
/// names it in its import table would not even start there.
struct Library {
    start: unsafe extern "system" fn(u32, u32) -> HRESULT,
    attribute: unsafe extern "system" fn(*mut *mut c_void, u32) -> HRESULT,
    file: unsafe extern "system" fn(i32, i32, i32, PCWSTR, *mut *mut c_void) -> HRESULT,
}
impl Library {
    fn load() -> Option<Self> {
        // SAFETY: only the system's own folder is searched, the library stays loaded, and the types are those of
        // `mfapi.h`.
        unsafe {
            let library = LoadLibraryExW(w!("mfplat.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32);
            let library = library.ok()?;
            let find = |name: PCSTR| GetProcAddress(library, name);
            Some(Self {
                start: std::mem::transmute::<
                    unsafe extern "system" fn() -> isize,
                    unsafe extern "system" fn(u32, u32) -> HRESULT,
                >(find(s!("MFStartup"))?),
                attribute: std::mem::transmute::<
                    unsafe extern "system" fn() -> isize,
                    unsafe extern "system" fn(*mut *mut c_void, u32) -> HRESULT,
                >(find(s!("MFCreateAttributes"))?),
                file: std::mem::transmute::<
                    unsafe extern "system" fn() -> isize,
                    unsafe extern "system" fn(i32, i32, i32, PCWSTR, *mut *mut c_void) -> HRESULT,
                >(find(s!("MFCreateFile"))?),
            })
        }
    }
}

/// A sound or a video that is open. Stays on the thread that opened it.
pub struct Film {
    engine: IMFMediaEngineEx,
    canvas: Option<(IWICBitmap, u32, u32)>,
    length: f64,
    event: Receiver<i32>,
    broken: bool,
}

/// The size of a picture, even and no longer or wider than allowed.
fn fit(width: u32, height: u32) -> Option<(u32, u32)> {
    let scale = (f64::from(FILM_EDGE) / f64::from(width.max(height))).min(1.);
    let side = |length: u32| ((f64::from(length) * scale / 2.).round() as u32 * 2).max(2);
    (width > 0 && height > 0).then(|| (side(width), side(height)))
}
fn start(library: &Library, path: &Path) -> Result<(IMFMediaEngineEx, Receiver<i32>)> {
    let (to, from) = channel();
    let note: IMFMediaEngineNotify = Note(to).into();
    // SAFETY: each pointer that a function fills is taken over once, and only after it succeeded. The file is given as
    // a stream of bytes, so that nothing in it can lead to another address.
    unsafe {
        let mut attribute = std::ptr::null_mut();
        (library.attribute)(&mut attribute, 2).ok()?;
        let attribute = IMFAttributes::from_raw(attribute);
        attribute.SetUnknown(&MF_MEDIA_ENGINE_CALLBACK, &note)?;
        let format = DXGI_FORMAT_B8G8R8A8_UNORM.0 as u32;
        attribute.SetUINT32(&MF_MEDIA_ENGINE_VIDEO_OUTPUT_FORMAT, format)?;
        let factory: IMFMediaEngineClassFactory =
            CoCreateInstance(&CLSID_MFMediaEngineClassFactory, None, CLSCTX_ALL)?;
        let engine = factory.CreateInstance(0, &attribute)?;
        let engine: IMFMediaEngineEx = engine.cast()?;
        let mut stream = std::ptr::null_mut();
        let name = HSTRING::from(path);
        (library.file)(
            MF_ACCESSMODE_READ.0,
            MF_OPENMODE_FAIL_IF_NOT_EXIST.0,
            MF_FILEFLAGS_NONE.0,
            PCWSTR(name.as_ptr()),
            &mut stream,
        )
        .ok()?;
        let stream = IMFByteStream::from_raw(stream);
        // Its name tells a format that its bytes leave open.
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        engine.SetSourceFromByteStream(&stream, &BSTR::from(name.as_ref()))?;
        Ok((engine, from))
    }
}
fn canvas(engine: &IMFMediaEngineEx) -> Option<(IWICBitmap, u32, u32)> {
    // SAFETY: the engine is alive and told us that it has a picture.
    unsafe {
        let (mut width, mut height) = (0, 0);
        engine
            .GetNativeVideoSize(Some(&mut width), Some(&mut height))
            .ok()?;
        // The engine turns the picture upright by itself, and tells its size as it lies in the file.
        let (width, height) = fit(width, height)?;
        let factory: IWICImagingFactory =
            CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER).ok()?;
        let bitmap = factory.CreateBitmap(
            width,
            height,
            &GUID_WICPixelFormat32bppPBGRA,
            WICBitmapCacheOnDemand,
        );
        Some((bitmap.ok()?, width, height))
    }
}

impl Film {
    pub fn open(path: &Path) -> std::result::Result<Self, Refusal> {
        // SAFETY: called on the one thread that uses the engine. It may have been done before, which is no failure.
        let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let library = Library::load().ok_or(Refusal::Absent)?;
        // SAFETY: the signature is that of `mfapi.h`.
        unsafe { (library.start)(MF_VERSION, MFSTARTUP_FULL) }
            .ok()
            .map_err(|_| Refusal::Absent)?;
        let (engine, event) = start(&library, path).map_err(|_| Refusal::Unreadable)?;
        let end = std::time::Instant::now() + PATIENCE;
        loop {
            let left = end.saturating_duration_since(std::time::Instant::now());
            let next = event.recv_timeout(left).map_err(|_| Refusal::Unreadable)?;
            match MF_MEDIA_ENGINE_EVENT(next) {
                MF_MEDIA_ENGINE_EVENT_FIRSTFRAMEREADY | MF_MEDIA_ENGINE_EVENT_CANPLAY => break,
                MF_MEDIA_ENGINE_EVENT_ERROR => {
                    // SAFETY: the engine is alive.
                    let why = unsafe { engine.GetError().map(|why| why.GetExtendedErrorCode()) };
                    let silent = matches!(why, Ok(Err(why)) if why.code() == NO_DEVICE);
                    return Err(if silent {
                        Refusal::Mute
                    } else {
                        Refusal::Unreadable
                    });
                }
                _ => {}
            }
        }
        // SAFETY: the engine is alive.
        let (seen, length) = unsafe { (engine.HasVideo().as_bool(), engine.GetDuration()) };
        Ok(Self {
            canvas: seen.then(|| canvas(&engine)).flatten(),
            engine,
            event,
            broken: false,
            length: if length.is_finite() {
                length.max(0.)
            } else {
                0.
            },
        })
    }
    pub fn length(&self) -> f64 {
        self.length
    }
    pub fn pictured(&self) -> bool {
        self.canvas.is_some()
    }
    /// None when it broke while it played.
    pub fn now(&mut self) -> Option<Moment> {
        let failed = |event: i32| event == MF_MEDIA_ENGINE_EVENT_ERROR.0;
        self.broken |= self.event.try_iter().any(failed);
        // SAFETY: the engine is alive.
        let (at, still, busy) = unsafe {
            let still = self.engine.IsPaused().as_bool() || self.engine.IsEnded().as_bool();
            let busy = self.engine.IsSeeking().as_bool();
            (self.engine.GetCurrentTime(), still, busy)
        };
        (!self.broken).then(|| Moment {
            at: if at.is_finite() { at.max(0.) } else { 0. },
            playing: !still,
            busy,
        })
    }
    /// What cannot be done is not done, and `now` tells.
    pub fn act(&mut self, act: &Act) {
        // SAFETY: the engine is alive. From its end, `Play` begins again by itself.
        let _ = unsafe {
            match act {
                Act::Play => self.engine.Play(),
                Act::Pause => self.engine.Pause(),
                Act::Seek(at) => self.engine.SetCurrentTime(*at),
                Act::Mute(on) => self.engine.SetMuted(*on),
            }
        };
    }
    /// The picture of this moment, unless it was given already.
    pub fn picture(&mut self) -> Option<(u32, u32, Vec<u8>)> {
        let (bitmap, width, height) = self.canvas.as_ref()?;
        let (width, height) = (*width, *height);
        // SAFETY: the bitmap has the size that is named here, and `byte` has room for all of it.
        unsafe {
            // Asked by hand, because the wrapper takes "nothing new" for a success like any other.
            let mut at = 0;
            let tick = Interface::vtable(&self.engine).base__.OnVideoStreamTick;
            if tick(self.engine.as_raw(), &mut at) != S_OK {
                return None;
            }
            let all = RECT {
                left: 0,
                top: 0,
                right: width as i32,
                bottom: height as i32,
            };
            let to: IUnknown = bitmap.cast().ok()?;
            self.engine.TransferVideoFrame(&to, None, &all, None).ok()?;
            let mut byte = vec![0; width as usize * height as usize * 4];
            bitmap.CopyPixels(null(), width * 4, &mut byte).ok()?;
            Some((width, height, byte))
        }
    }
}
impl Drop for Film {
    fn drop(&mut self) {
        // SAFETY: the last call it gets.
        let _ = unsafe { self.engine.Shutdown() };
    }
}
