//! Where a sound or a video is, as its controls show it.

/// How many answers may still tell the old place after it was sent to another one.
const PATIENCE: u8 = 15;
/// Two places this near are the same.
const NEAR: f64 = 0.3;

#[derive(Default)]
pub struct Clock {
    pub at: f64,
    /// 0 when nobody knows.
    pub length: f64,
    pub playing: bool,
    goal: Option<(f64, u8)>,
}
impl Clock {
    pub fn new(length: f64) -> Self {
        Self {
            length,
            ..Self::default()
        }
    }
    /// The player tells where it is. On its way to another place it first tells the old one, which nobody wants to see.
    pub fn tell(&mut self, at: f64, playing: bool) {
        self.playing = playing;
        self.goal = self
            .goal
            .filter(|(goal, left)| (at - goal).abs() > NEAR && *left > 0)
            .map(|(goal, left)| (goal, left - 1));
        if self.goal.is_none() {
            self.at = at;
        }
    }
    /// Sends it to a share of its length, and says which second that is.
    pub fn seek(&mut self, share: f32) -> f64 {
        self.at = f64::from(share.clamp(0., 1.)) * self.length;
        self.goal = Some((self.at, PATIENCE));
        self.at
    }
    pub fn share(&self) -> f32 {
        if self.length > 0. {
            (self.at / self.length).clamp(0., 1.) as f32
        } else {
            0.
        }
    }
}

/// `1:02:03`, or `2:03` for less than an hour.
pub fn label(second: f64) -> String {
    let all = second.max(0.) as u64;
    let (hour, minute, second) = (all / 3_600, all / 60 % 60, all % 60);
    if hour > 0 {
        format!("{hour}:{minute:02}:{second:02}")
    } else {
        format!("{minute}:{second:02}")
    }
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn a_time_reads_like_a_clock() {
        let read = [0., 5.9, 65., 3_723.].map(label);
        assert_eq!(read, ["0:00", "0:05", "1:05", "1:02:03"]);
    }

    #[test]
    fn the_knob_stays_where_it_was_put_until_the_player_arrives() {
        let mut clock = Clock::new(100.);
        clock.tell(10., true);
        assert_eq!(clock.seek(0.5), 50.);
        clock.tell(10.1, true);
        assert_eq!(clock.at, 50.);
        clock.tell(50.1, true);
        assert_eq!(clock.at, 50.1);
        clock.tell(51., false);
        assert_eq!((clock.at, clock.playing), (51., false));
        // One that never arrives is believed in the end.
        clock.seek(2.);
        for _ in 0..=PATIENCE {
            clock.tell(51., false);
        }
        assert_eq!(clock.at, 51.);
    }

    #[test]
    fn a_length_that_nobody_knows_is_no_place() {
        let mut clock = Clock::new(0.);
        assert_eq!(clock.seek(0.5), 0.);
        clock.tell(9., true);
        assert_eq!(clock.share(), 0.);
    }
}
