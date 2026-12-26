//! What the readers of files share.
use objc::{class, msg_send, runtime::Object, sel, sel_impl};
use std::{os::unix::ffi::OsStrExt, path::Path};

/// An object that is let go of with this. Stays on the thread that made it.
pub struct Owned(pub *mut Object);
impl Owned {
    /// Takes over what `alloc` and `init` returned. None if that failed.
    ///
    /// # Safety
    /// The object is null or carries a reference that nobody else gives back.
    pub unsafe fn new(object: *mut Object) -> Option<Self> {
        // Not `then_some`: that would make one of null first, and then let go of it.
        (!object.is_null()).then(|| Self(object))
    }
}
impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: `new` was given this reference.
        unsafe {
            let _: () = msg_send![self.0, release];
        }
    }
}

/// The address of a local file. The pool of the caller owns it.
pub fn file_url(path: &Path) -> Option<*mut Object> {
    let byte = path.as_os_str().as_bytes();
    // SAFETY: the bytes outlive the call, which copies them, and null is checked before use.
    unsafe {
        let manager: *mut Object = msg_send![class!(NSFileManager), defaultManager];
        let text: *mut Object = msg_send![manager,
            stringWithFileSystemRepresentation: byte.as_ptr() length: byte.len()];
        if text.is_null() {
            return None;
        }
        let url: *mut Object = msg_send![class!(NSURL), fileURLWithPath: text];
        (!url.is_null()).then_some(url)
    }
}
