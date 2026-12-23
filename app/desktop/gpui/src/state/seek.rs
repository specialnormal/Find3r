//! Type-ahead: letters typed close together select the first name they begin.
use std::time::{Duration, Instant};

const PAUSE: Duration = Duration::from_millis(900);

#[derive(Default)]
pub struct Seek {
    text: String,
    last: Option<Instant>,
}

impl Seek {
    pub fn push(&mut self, text: &str, now: Instant) -> &str {
        if self.last.is_none_or(|last| now - last > PAUSE) {
            self.text.clear();
        }
        self.last = Some(now);
        self.text.push_str(&text.to_lowercase());
        &self.text
    }
    /// A space continues a name being typed. Otherwise it is Quick Look.
    pub fn active(&self, now: Instant) -> bool {
        !self.text.is_empty() && self.last.is_some_and(|last| now - last <= PAUSE)
    }
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn quick_letters_join_and_a_pause_starts_again() {
        let start = Instant::now();
        let mut typed = Seek::default();
        typed.push("R", start);
        assert_eq!(typed.push("e", start + Duration::from_millis(200)), "re");
        assert!(typed.active(start + Duration::from_millis(300)));
        let later = start + Duration::from_secs(3);
        assert!(!typed.active(later));
        assert_eq!(typed.push("x", later), "x");
    }
}
