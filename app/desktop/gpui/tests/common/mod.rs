// Each test program uses its own part of this.
#![allow(dead_code)]
pub mod stage;

use std::{
    future::Future,
    path::Path,
    pin::pin,
    sync::Arc,
    task::{Context, Poll, Wake, Waker},
    thread::Thread,
    time::Duration,
};

/// Gives the scripted helper another name, which tells it what to play.
pub fn helper_at(path: &Path) {
    let own = env!("CARGO_BIN_EXE_find3r-fake");
    #[cfg(unix)]
    std::os::unix::fs::symlink(own, path).unwrap();
    // Windows lets only some users make symlinks.
    #[cfg(not(unix))]
    std::fs::copy(own, path).unwrap();
}

/// Blocks on a future, failing instead of hanging when nothing answers.
#[track_caller]
pub fn wait<T: Send + 'static>(future: impl Future<Output = T> + Send + 'static) -> T {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(block(future));
    });
    rx.recv_timeout(Duration::from_secs(10))
        .expect("an answer within 10 s")
}

struct Unpark(Thread);
impl Wake for Unpark {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }
}
fn block<T>(future: impl Future<Output = T>) -> T {
    let waker = Waker::from(Arc::new(Unpark(std::thread::current())));
    let mut future = pin!(future);
    loop {
        match future.as_mut().poll(&mut Context::from_waker(&waker)) {
            Poll::Ready(value) => return value,
            Poll::Pending => std::thread::park(),
        }
    }
}
