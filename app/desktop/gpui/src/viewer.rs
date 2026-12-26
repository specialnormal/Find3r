//! Reading files that only the system knows how to read, in a process of its own: this program started a second time.
//! The bucket is untrusted and the system's readers are large, so one that crashes or hangs must not take the window
//! with it. It keeps the user's rights: this contains accidents, it is no sandbox.
use crate::{native, service};
use async_channel::{Receiver, Sender};
use gpui::BackgroundExecutor;
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsStr,
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

/// Makes this program a viewer of the file that follows.
pub const FLAG: &str = "--viewer";
/// The longest side of a picture, which fills a large screen.
pub const EDGE: u32 = 2_560;
/// The same for a video, of which many a second are copied.
pub const FILM_EDGE: u32 = 1_280;
/// Pages that are offered. A longer document says that it was cut.
pub const PAGE: usize = 500;
/// How long one answer may take.
pub const PATIENCE: Duration = Duration::from_secs(10);
/// Longer than any answer apart from its pixels.
const LINE: u64 = 64 * 1_024;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum Ask {
    /// Opens the file. Always the first.
    Paper,
    /// One page, so many pixels wide.
    Page { at: usize, width: u32 },
    /// Opens the file as a sound or a video, which does not start by itself.
    Film,
    /// Where it is, with a picture if there is a new one.
    Now,
    /// Does something, then answers as to `Now`.
    Act(Act),
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum Act {
    Play,
    Pause,
    /// To a second.
    Seek(f64),
    Mute(bool),
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum Tell {
    /// The sizes of the first pages, and how many there are.
    Paper {
        page: Vec<[f32; 2]>,
        count: usize,
    },
    /// As many bytes follow as the picture needs, blue first.
    Picture {
        width: u32,
        height: u32,
    },
    /// Its length in seconds, 0 when nobody knows, and whether it has pictures that can be shown.
    Film {
        length: f64,
        pictured: bool,
    },
    /// The second it is at, whether it goes on, whether it is on its way to another second, and the size of the
    /// picture that follows.
    Now {
        at: f64,
        playing: bool,
        busy: bool,
        picture: Option<(u32, u32)>,
    },
    Refused(Refusal),
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Refusal {
    Locked,
    Unreadable,
    /// The computer has nothing to play a sound with.
    Mute,
    /// This edition of Windows came without what plays media.
    Absent,
}

/// The size of a page that is `width` pixels wide, or less when it would be too long.
pub fn fit([wide, high]: [f32; 2], width: u32) -> (u32, u32) {
    let edge = EDGE as f32;
    let scale = (width as f32 / wide).min(edge / wide).min(edge / high);
    let side = |length: f32| ((length * scale).round() as u32).clamp(1, EDGE);
    (side(wide), side(high))
}
fn length(width: u32, height: u32) -> Option<usize> {
    let within = |side| (1..=EDGE).contains(&side);
    (within(width) && within(height)).then(|| width as usize * height as usize * 4)
}

// In the second process

/// Where a film is.
pub struct Moment {
    pub at: f64,
    pub playing: bool,
    pub busy: bool,
}

/// Serves one file, if this process was started for that. It ends with the window, also when it hangs: a thread does
/// nothing but listen.
pub fn serve() -> bool {
    let mut argument = std::env::args_os().skip(1);
    if argument.next().as_deref() != Some(OsStr::new(FLAG)) {
        return false;
    }
    let Some(path) = argument.next() else {
        return true;
    };
    let (to, from) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            let Some(ask) = line.ok().and_then(|line| serde_json::from_str(&line).ok()) else {
                break;
            };
            let _ = to.send(ask);
            native::wake();
        }
        std::process::exit(0);
    });
    let mut open = Open::default();
    loop {
        // What plays needs this thread between two questions.
        let ask = if open.film.is_some() {
            native::listen(&from)
        } else {
            from.recv().ok()
        };
        let Some(ask) = ask else { return true };
        let (tell, byte) = open.answer(Path::new(&path), &ask);
        if send(&tell, &byte).is_err() {
            return true;
        }
    }
}
#[derive(Default)]
struct Open {
    paper: Option<native::Paper>,
    film: Option<native::Film>,
}
impl Open {
    fn answer(&mut self, path: &Path, ask: &Ask) -> (Tell, Vec<u8>) {
        let unreadable = || (Tell::Refused(Refusal::Unreadable), vec![]);
        match ask {
            Ask::Paper => match native::Paper::open(path) {
                Ok(open) => {
                    let count = open.count();
                    let page: Option<Vec<_>> =
                        (0..count.min(PAGE)).map(|at| open.size(at)).collect();
                    self.paper = Some(open);
                    match page {
                        Some(page) if count > 0 => (Tell::Paper { page, count }, vec![]),
                        _ => unreadable(),
                    }
                }
                Err(refusal) => (Tell::Refused(refusal), vec![]),
            },
            Ask::Page { at, width } => self
                .paper
                .as_ref()
                .and_then(|paper| {
                    let (width, height) = fit(paper.size(*at)?, *width);
                    paper.draw(*at, width, height)
                })
                .map_or_else(unreadable, |(width, height, byte)| {
                    (Tell::Picture { width, height }, byte)
                }),
            Ask::Film => match native::Film::open(path) {
                Ok(film) => {
                    let (length, pictured) = (film.length(), film.pictured());
                    self.film = Some(film);
                    (Tell::Film { length, pictured }, vec![])
                }
                Err(refusal) => (Tell::Refused(refusal), vec![]),
            },
            Ask::Now | Ask::Act(_) => {
                let Some(film) = &mut self.film else {
                    return unreadable();
                };
                if let Ask::Act(act) = ask {
                    film.act(act);
                }
                let Some(Moment { at, playing, busy }) = film.now() else {
                    return unreadable();
                };
                let (picture, byte) = film
                    .picture()
                    .map_or((None, vec![]), |(width, height, byte)| {
                        (Some((width, height)), byte)
                    });
                (
                    Tell::Now {
                        at,
                        playing,
                        busy,
                        picture,
                    },
                    byte,
                )
            }
        }
    }
}
/// Writes one answer to the window.
pub fn send(tell: &Tell, byte: &[u8]) -> io::Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, tell)?;
    out.write_all(b"\n")?;
    out.write_all(byte)?;
    out.flush()
}

// In the window

/// The other process is gone, or can no longer be trusted.
#[derive(Debug, PartialEq, Eq)]
pub struct Lost;
type Answer = Result<(Tell, Vec<u8>), Lost>;

/// Dropping it ends the other process, whatever that is doing.
pub struct Viewer {
    ask: Sender<(Ask, Sender<Answer>)>,
    child: Arc<Mutex<Option<Child>>>,
}
fn end(child: &Mutex<Option<Child>>) {
    if let Some(child) = &mut *child.lock().unwrap_or_else(PoisonError::into_inner) {
        let _ = child.kill();
    }
}
impl Drop for Viewer {
    fn drop(&mut self) {
        end(&self.child);
    }
}

impl Viewer {
    pub fn start(program: &Path, path: &Path) -> io::Result<Self> {
        let mut command = Command::new(program);
        command
            .arg(FLAG)
            .arg(path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = service::spawn(&mut command)?;
        let pipe = child.stdin.take().zip(child.stdout.take());
        let child = Arc::new(Mutex::new(Some(child)));
        let (ask, from) = async_channel::unbounded();
        let own = child.clone();
        std::thread::spawn(move || {
            if let Some((to, back)) = pipe {
                talk(&from, to, BufReader::new(back));
            }
            from.close();
            // Whoever still waits in the queue hears that nobody will answer.
            while from.try_recv().is_ok() {}
            end(&own);
            // Out of the lock before the wait, so that nobody who ends it waits as well.
            let child = own.lock().unwrap_or_else(PoisonError::into_inner).take();
            if let Some(mut child) = child {
                let _ = child.wait();
            }
        });
        Ok(Self { ask, child })
    }
    /// One answer. Nobody waits longer than [`PATIENCE`]: a process that is still silent then is ended.
    pub fn ask(
        &self,
        ask: Ask,
        clock: &BackgroundExecutor,
    ) -> impl Future<Output = Answer> + Send + use<> {
        let (to, answer) = async_channel::bounded(1);
        // One that is gone drops the question, and with it the end that would answer.
        let _ = self.ask.try_send((ask, to));
        let (rest, child) = (clock.timer(PATIENCE), self.child.clone());
        let watch = clock.spawn(async move {
            rest.await;
            end(&child);
        });
        async move {
            let answer = answer.recv().await.unwrap_or(Err(Lost));
            drop(watch);
            answer
        }
    }
}

/// Passes one question on at a time, until the window or the other process is gone.
fn talk(
    from: &Receiver<(Ask, Sender<Answer>)>,
    mut to: ChildStdin,
    mut back: BufReader<ChildStdout>,
) {
    while let Ok((ask, reply)) = from.recv_blocking() {
        // Whoever asked has moved on.
        if reply.is_closed() {
            continue;
        }
        let answer = serde_json::to_string(&ask)
            .map_err(io::Error::from)
            .and_then(|line| writeln!(to, "{line}"))
            .and_then(|()| to.flush())
            .map_err(|_| Lost)
            .and_then(|()| receive(&mut back));
        let lost = answer.is_err();
        let _ = reply.try_send(answer);
        if lost {
            return;
        }
    }
}
fn second(value: &f64) -> Result<(), Lost> {
    (value.is_finite() && *value >= 0.)
        .then_some(())
        .ok_or(Lost)
}
/// Believes nothing: sizes are checked before anything is allocated for them.
fn receive(back: &mut impl BufRead) -> Answer {
    let mut line = Vec::new();
    back.take(LINE)
        .read_until(b'\n', &mut line)
        .map_err(|_| Lost)?;
    let tell = serde_json::from_slice(&line).map_err(|_| Lost)?;
    let mut byte = Vec::new();
    match &tell {
        Tell::Picture { width, height } => {
            byte = vec![0; length(*width, *height).ok_or(Lost)?];
            back.read_exact(&mut byte).map_err(|_| Lost)?;
        }
        Tell::Paper { page, count } => {
            let sound = |side: &f32| side.is_finite() && *side > 0.;
            if page.is_empty()
                || page.len() > PAGE
                || page.len() > *count
                || !page.iter().flatten().all(sound)
            {
                return Err(Lost);
            }
        }
        Tell::Now { at, picture, .. } => {
            second(at)?;
            if let Some((width, height)) = picture {
                byte = vec![0; length(*width, *height).ok_or(Lost)?];
                back.read_exact(&mut byte).map_err(|_| Lost)?;
            }
        }
        Tell::Film { length, .. } => second(length)?,
        Tell::Refused(_) => {}
    }
    Ok((tell, byte))
}

#[cfg(test)]
mod test {
    use super::*;

    fn read(text: &str) -> Answer {
        receive(&mut BufReader::new(text.as_bytes()))
    }

    #[test]
    fn a_picture_is_as_large_as_it_says_and_no_larger_than_allowed() {
        let line = "{\"Picture\":{\"width\":1,\"height\":2}}\n";
        let (tell, byte) = read(&format!("{line}12345678")).unwrap();
        assert_eq!(
            tell,
            Tell::Picture {
                width: 1,
                height: 2
            }
        );
        assert_eq!(byte, b"12345678");
        assert_eq!(read(&format!("{line}1234")), Err(Lost));
        for (width, height) in [(EDGE + 1, 1), (u32::MAX, u32::MAX), (0, 1)] {
            let line = format!("{{\"Picture\":{{\"width\":{width},\"height\":{height}}}}}\n");
            assert_eq!(read(&line), Err(Lost), "{width} x {height}");
        }
    }

    #[test]
    fn a_document_has_pages_with_a_size() {
        let paper = |page: &str, count| {
            read(&format!(
                "{{\"Paper\":{{\"page\":{page},\"count\":{count}}}}}\n"
            ))
        };
        assert!(paper("[[10,20]]", 9).is_ok());
        assert_eq!(paper("[]", 0), Err(Lost));
        assert_eq!(paper("[[0,20]]", 1), Err(Lost));
        assert_eq!(paper("[[-1,20]]", 1), Err(Lost));
        assert_eq!(paper("[[1,2],[1,2]]", 1), Err(Lost));
        let many = vec!["[1,2]"; PAGE + 1].join(",");
        assert_eq!(paper(&format!("[{many}]"), PAGE + 1), Err(Lost));
        assert_eq!(read(""), Err(Lost));
        assert_eq!(read(&"x".repeat(LINE as usize * 2)), Err(Lost));
    }

    #[test]
    fn a_film_is_at_a_second_and_brings_the_picture_it_announces() {
        let now = |at: &str, picture: &str, byte: &str| {
            read(&format!(
                "{{\"Now\":{{\"at\":{at},\"playing\":true,\"busy\":false,\"picture\":{picture}}}}}\n{byte}"
            ))
        };
        assert!(now("1.5", "null", "").is_ok());
        assert_eq!(now("1.5", "[1,1]", "1234").unwrap().1, b"1234");
        assert_eq!(now("1.5", "[1,1]", "123"), Err(Lost));
        assert_eq!(now("1.5", "[1,99999]", "1234"), Err(Lost));
        assert_eq!(now("-1", "null", ""), Err(Lost));
        assert_eq!(
            read("{\"Film\":{\"length\":-1,\"pictured\":true}}\n"),
            Err(Lost)
        );
    }

    #[test]
    fn a_page_fits_the_width_unless_it_would_be_too_long() {
        assert_eq!(fit([300., 400.], 600), (600, 800));
        assert_eq!(fit([300., 400.], 9_000), (1_920, 2_560));
        assert_eq!(fit([10., 100_000.], 600), (1, 2_560));
    }
}
