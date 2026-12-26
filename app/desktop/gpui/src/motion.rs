//! Playing an animated GIF. One picture is decoded at a time and the file is read again for each turn, so a long
//! animation takes no more memory than a short one.
use crate::picture;
use async_channel::{Receiver, Sender, bounded};
use gpui::RenderImage;
use image::{AnimationDecoder, Frame, ImageDecoder, ImageResult, Limits, codecs::gif::GifDecoder};
use std::{
    fs::File,
    io::{BufReader, Seek},
    path::Path,
    thread,
    time::Duration,
};

/// Larger ones stay still. Every picture of the animation is decoded and sent to the graphics card.
const PIXEL_LIMIT: u64 = 4_000_000;
const EDGE: u32 = 1_280;
/// What the decoder may hold: the picture so far, the next part of it, and both together, at four bytes a pixel.
const BYTE_LIMIT: u64 = PIXEL_LIMIT * 4 * 3;
/// Such a short delay is a mistake that browsers correct in this way too.
const HASTE: Duration = Duration::from_millis(10);
const USUAL: Duration = Duration::from_millis(100);

/// One picture, and how long it stays.
pub struct Step {
    pub image: RenderImage,
    pub rest: Duration,
}

fn open(mut file: &File) -> ImageResult<GifDecoder<BufReader<&File>>> {
    file.rewind()?;
    let mut decoder = GifDecoder::new(BufReader::new(file))?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(BYTE_LIMIT);
    decoder.set_limits(limits)?;
    Ok(decoder)
}
fn step(frame: Frame) -> Step {
    let rest = Duration::from(frame.delay());
    Step {
        image: picture::shown(picture::fit(frame.into_buffer().into(), EDGE)),
        rest: if rest <= HASTE { USUAL } else { rest },
    }
}
/// Ends when nobody listens any more, when there is only one picture, or at the first one that is damaged.
fn run(file: &File, to: &Sender<Step>) -> ImageResult<()> {
    loop {
        let mut frame = open(file)?.into_frames().peekable();
        let mut single = true;
        while let Some(one) = frame.next() {
            let one = one?;
            if single && frame.peek().is_none() {
                return Ok(());
            }
            single = false;
            if to.send_blocking(step(one)).is_err() {
                return Ok(());
            }
        }
        if single {
            return Ok(());
        }
    }
}

/// The pictures of an animated GIF in turn, over and over. None for any other file. Dropping the receiver ends it.
pub fn play(path: &Path) -> Option<Receiver<Step>> {
    let file = File::open(path).ok()?;
    let (width, height) = open(&file).ok()?.dimensions();
    if u64::from(width) * u64::from(height) > PIXEL_LIMIT {
        return None;
    }
    let (to, from) = bounded(1);
    // A thread of its own, because the decoder may not move between threads.
    thread::Builder::new()
        .name("motion".into())
        .spawn(move || run(&file, &to))
        .ok()?;
    Some(from)
}

#[cfg(test)]
mod test {
    use super::*;
    use image::{Delay, Rgba, RgbaImage, codecs::gif::GifEncoder};
    use std::{fs, path::PathBuf};

    const RED: [u8; 4] = [255, 0, 0, 255];
    const BLUE: [u8; 4] = [0, 0, 255, 255];

    fn file(name: &str, size: u32, frame: &[([u8; 4], u32)]) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("find3r-motion-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let path = folder.join(name);
        let mut gif = GifEncoder::new(File::create(&path).unwrap());
        for (color, delay) in frame {
            let image = RgbaImage::from_pixel(size, size, Rgba(*color));
            let delay = Delay::from_numer_denom_ms(*delay, 1);
            gif.encode_frame(Frame::from_parts(image, 0, 0, delay))
                .unwrap();
        }
        path
    }
    /// The strongest color, with blue first as GPUI wants it.
    fn color(step: &Step) -> &'static str {
        let pixel = step.image.as_bytes(0).unwrap();
        if pixel[0] > pixel[2] { "blue" } else { "red" }
    }

    #[test]
    fn the_pictures_come_in_order_and_begin_again() {
        let from = play(&file("order.gif", 8, &[(RED, 50), (BLUE, 200)])).unwrap();
        let step: Vec<Step> = (0..5).map(|_| from.recv_blocking().unwrap()).collect();
        let seen: Vec<_> = step.iter().map(color).collect();
        assert_eq!(seen, ["red", "blue", "red", "blue", "red"]);
        let rest: Vec<_> = step.iter().map(|one| one.rest.as_millis()).collect();
        assert_eq!(rest, [50, 200, 50, 200, 50]);
    }

    #[test]
    fn a_part_of_a_picture_as_large_as_may_be_still_fits() {
        let folder = std::env::temp_dir().join(format!("find3r-motion-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let path = folder.join("part.gif");
        let mut gif = GifEncoder::new_with_speed(File::create(&path).unwrap(), 30);
        for (width, color) in [(2_000, RED), (1_999, BLUE)] {
            let image = RgbaImage::from_pixel(width, 2_000, Rgba(color));
            gif.encode_frame(Frame::new(image)).unwrap();
        }
        drop(gif);
        let from = play(&path).unwrap();
        assert_eq!(color(&from.recv_blocking().unwrap()), "red");
        assert_eq!(color(&from.recv_blocking().unwrap()), "blue");
    }

    #[test]
    fn a_delay_too_short_to_be_meant_is_the_usual_one() {
        let from = play(&file("haste.gif", 8, &[(RED, 0), (BLUE, 20)])).unwrap();
        assert_eq!(from.recv_blocking().unwrap().rest, USUAL);
        assert_eq!(from.recv_blocking().unwrap().rest.as_millis(), 20);
    }

    #[test]
    fn a_single_picture_does_not_move() {
        let from = play(&file("single.gif", 8, &[(RED, 50)])).unwrap();
        assert!(from.recv_blocking().is_err());
    }

    #[test]
    fn a_damaged_picture_ends_it_instead_of_beginning_again() {
        let path = file("damaged.gif", 64, &[(RED, 50), (BLUE, 50), (RED, 50)]);
        let byte = fs::read(&path).unwrap();
        fs::write(&path, &byte[..byte.len() * 2 / 3]).unwrap();
        let from = play(&path).unwrap();
        let count = std::iter::from_fn(|| from.recv_blocking().ok()).count();
        assert!(count < 3, "{count}");
    }

    #[test]
    fn what_is_no_animation_or_too_large_is_left_alone() {
        assert!(play(&file("large.gif", 2_100, &[(RED, 50), (BLUE, 50)])).is_none());
        let text = file("text.gif", 8, &[(RED, 50)]);
        fs::write(&text, b"no image").unwrap();
        assert!(play(&text).is_none());
        assert!(play(Path::new("/none")).is_none());
    }

    #[test]
    fn a_picture_is_no_larger_than_the_sheet_needs() {
        let from = play(&file("wide.gif", 1_600, &[(RED, 50), (BLUE, 50)])).unwrap();
        let size = from.recv_blocking().unwrap().image.size(0);
        assert_eq!((size.width.0, size.height.0), (1_280, 1_280));
    }
}
