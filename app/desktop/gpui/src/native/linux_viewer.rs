//! No Linux has readers for PDFs, sounds and videos that every other has too, and Find3r brings none along. So the window
//! never starts a viewer there, and one that is started by hand refuses.
use crate::viewer::{Act, Ask, Moment, Refusal};
use std::{path::Path, sync::mpsc::Receiver};

pub fn listen(from: &Receiver<Ask>) -> Option<Ask> {
    from.recv().ok()
}
/// `listen` hears by itself.
pub fn wake() {}

pub enum Paper {}
impl Paper {
    pub fn open(_: &Path) -> Result<Self, Refusal> {
        Err(Refusal::Absent)
    }
    pub fn count(&self) -> usize {
        match *self {}
    }
    pub fn size(&self, _: usize) -> Option<[f32; 2]> {
        match *self {}
    }
    pub fn draw(&self, _: usize, _: u32, _: u32) -> Option<(u32, u32, Vec<u8>)> {
        match *self {}
    }
}

pub enum Film {}
impl Film {
    pub fn open(_: &Path) -> Result<Self, Refusal> {
        Err(Refusal::Absent)
    }
    pub fn length(&self) -> f64 {
        match *self {}
    }
    pub fn pictured(&self) -> bool {
        match *self {}
    }
    pub fn now(&mut self) -> Option<Moment> {
        match *self {}
    }
    pub fn act(&mut self, _: &Act) {
        match *self {}
    }
    pub fn picture(&mut self) -> Option<(u32, u32, Vec<u8>)> {
        match *self {}
    }
}
