//! The reader of PDF files that is part of Windows.
use crate::{
    picture,
    viewer::{EDGE, Refusal},
};
use std::path::Path;
use windows::{
    Data::Pdf::{PdfDocument, PdfPage, PdfPageRenderOptions},
    Storage::{
        FileAccessMode,
        Streams::{DataReader, IRandomAccessStream, InMemoryRandomAccessStream},
    },
    Win32::{
        Foundation::ERROR_WRONG_PASSWORD,
        Graphics::Imaging::CLSID_WICBmpEncoder,
        System::{
            Com::{COINIT_MULTITHREADED, CoInitializeEx},
            WinRT::CreateRandomAccessStreamOnFile,
        },
    },
    core::{HRESULT, HSTRING, Result},
};

pub struct Paper(PdfDocument);

/// The file is read, and nothing else.
fn stream(path: &Path) -> Result<IRandomAccessStream> {
    // SAFETY: the path is a string that outlives the call.
    unsafe { CreateRandomAccessStreamOnFile(&HSTRING::from(path), FileAccessMode::Read.0 as u32) }
}
fn draw(page: &PdfPage, width: u32, height: u32) -> Result<Vec<u8>> {
    let option = PdfPageRenderOptions::new()?;
    option.SetDestinationWidth(width)?;
    option.SetDestinationHeight(height)?;
    // The encoder itself, not the format it writes: Windows takes either and then draws nothing.
    option.SetBitmapEncoderId(CLSID_WICBmpEncoder)?;
    let to = InMemoryRandomAccessStream::new()?;
    page.RenderWithOptionsToStreamAsync(&to, &option)?.get()?;
    let size = u32::try_from(to.Size()?).unwrap_or(u32::MAX);
    let read = DataReader::CreateDataReader(&to.GetInputStreamAt(0)?)?;
    let size = read.LoadAsync(size)?.get()?;
    let mut byte = vec![0; size as usize];
    read.ReadBytes(&mut byte)?;
    Ok(byte)
}

impl Paper {
    pub fn open(path: &Path) -> std::result::Result<Self, Refusal> {
        // SAFETY: called on the one thread that uses the document. It may have been done before, which is no failure.
        let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        stream(path)
            .and_then(|from| PdfDocument::LoadFromStreamAsync(&from)?.get())
            .map(Self)
            .map_err(|error| {
                if error.code() == HRESULT::from_win32(ERROR_WRONG_PASSWORD.0) {
                    Refusal::Locked
                } else {
                    Refusal::Unreadable
                }
            })
    }
    pub fn count(&self) -> usize {
        self.0.PageCount().unwrap_or(0) as usize
    }
    fn page(&self, at: usize) -> Option<PdfPage> {
        self.0.GetPage(u32::try_from(at).ok()?).ok()
    }
    pub fn size(&self, at: usize) -> Option<[f32; 2]> {
        let size = self.page(at)?.Size().ok()?;
        Some([size.Width, size.Height])
    }
    /// The picture has the size that Windows gave it, which follows the scale of the screen.
    pub fn draw(&self, at: usize, width: u32, height: u32) -> Option<(u32, u32, Vec<u8>)> {
        let byte = draw(&self.page(at)?, width, height).ok()?;
        let image = image::load_from_memory_with_format(&byte, image::ImageFormat::Bmp).ok()?;
        let image = picture::blue_first(picture::fit(image, EDGE));
        Some((image.width(), image.height(), image.into_raw()))
    }
}
