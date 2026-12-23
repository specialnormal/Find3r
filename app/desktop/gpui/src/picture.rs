//! Reading one image. A few kilobytes can claim gigabytes of pixels, so the header is asked before anything is decoded.
use gpui::RenderImage;
use image::{DynamicImage, Frame, ImageDecoder, ImageError, ImageReader};
use std::{
    fs::File,
    io::{BufReader, Cursor, Read},
    path::Path,
};

/// The most pixels that are decoded, at four bytes each for a moment.
const PIXEL_LIMIT: u64 = 50_000_000;
/// What is kept is no longer or wider than this, which fills a large screen.
const EDGE: u32 = 2_560;
/// Larger than any copy the helper makes for a preview.
const BYTE_LIMIT: u64 = 64 * 1024 * 1024;

#[derive(Debug, PartialEq)]
pub enum Refusal {
    Large { width: u32, height: u32 },
    Unreadable,
}
impl Refusal {
    pub fn text(&self) -> String {
        match self {
            Self::Large { width, height } => {
                format!("This image is {width} × {height} pixels, too many to show here.")
            }
            Self::Unreadable => "This image cannot be shown here.".into(),
        }
    }
}
impl From<ImageError> for Refusal {
    fn from(_: ImageError) -> Self {
        Self::Unreadable
    }
}
impl From<std::io::Error> for Refusal {
    fn from(_: std::io::Error) -> Self {
        Self::Unreadable
    }
}

fn fits((width, height): (u32, u32)) -> Result<(), Refusal> {
    if u64::from(width) * u64::from(height) > PIXEL_LIMIT {
        return Err(Refusal::Large { width, height });
    }
    Ok(())
}

/// Reads no more than the header.
pub fn check(path: &Path) -> Result<(), Refusal> {
    let reader = ImageReader::new(BufReader::new(File::open(path)?)).with_guessed_format()?;
    fits(reader.into_dimensions()?)
}

/// The first picture in a file, upright and no larger than a screen. Runs off the main thread.
pub fn read(path: &Path) -> Result<RenderImage, Refusal> {
    let mut byte = Vec::new();
    File::open(path)?.take(BYTE_LIMIT).read_to_end(&mut byte)?;
    let mut decoder = ImageReader::new(Cursor::new(byte))
        .with_guessed_format()?
        .into_decoder()?;
    fits(decoder.dimensions())?;
    let turn = decoder.orientation()?;
    let mut image = DynamicImage::from_decoder(decoder)?;
    if image.width().max(image.height()) > EDGE {
        image = image.thumbnail(EDGE, EDGE);
    }
    image.apply_orientation(turn);
    let mut image = image.into_rgba8();
    // GPUI draws blue first.
    for pixel in image.pixels_mut() {
        pixel.0.swap(0, 2);
    }
    Ok(RenderImage::new(vec![Frame::new(image)]))
}

#[cfg(test)]
mod test {
    use super::*;
    use gpui::DevicePixels;
    use std::{fs, path::PathBuf};

    fn file(name: &str, byte: &[u8]) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("find3r-picture-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let path = folder.join(name);
        fs::write(&path, byte).unwrap();
        path
    }
    /// The start of a bitmap that claims a size, followed by no pixels at all.
    fn claim(width: u32, height: u32) -> Vec<u8> {
        let mut byte = b"BM".to_vec();
        for value in [54, 0, 54, 40, width, height] {
            byte.extend(value.to_le_bytes());
        }
        byte.extend([1, 0, 24, 0]);
        byte.extend([0; 24]);
        byte
    }

    #[test]
    fn a_small_file_that_claims_too_many_pixels_is_refused_by_its_header() {
        let path = file("bomb", &claim(30_000, 30_000));
        let refusal = Refusal::Large {
            width: 30_000,
            height: 30_000,
        };
        assert_eq!(check(&path), Err(refusal));
        assert!(matches!(read(&path), Err(Refusal::Large { .. })));
        assert_eq!(check(&file("text", b"no image")), Err(Refusal::Unreadable));
        assert_eq!(check(Path::new("/none")), Err(Refusal::Unreadable));
    }

    #[test]
    fn an_image_is_kept_no_larger_than_a_screen_with_blue_first() {
        let red = image::RgbImage::from_pixel(5_120, 100, image::Rgb([200, 10, 30]));
        let path = file("wide.png", &[]);
        red.save(&path).unwrap();
        assert_eq!(check(&path), Ok(()));
        let shown = read(&path).unwrap();
        let size = shown.size(0);
        assert_eq!(
            (size.width, size.height),
            (DevicePixels(2_560), DevicePixels(50))
        );
        assert_eq!(shown.as_bytes(0).unwrap()[..4], [30, 10, 200, 255]);
    }
}
