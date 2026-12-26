//! Where a sound or a video is, as its controls show it.

use crate::viewer::{Act, Ask};

/// How many answers may still tell that it is on its way before it is believed to be nowhere else.
const PATIENCE: u16 = 300;

#[derive(Default)]
pub struct Clock {
    pub at: f64,
    /// 0 when nobody knows.
    pub length: f64,
    pub playing: bool,
    goal: Option<u16>,
}
impl Clock {
    pub fn new(length: f64) -> Self {
        Self {
            length,
            ..Self::default()
        }
    }
    /// The player tells where it is. While it is on its way to another place, nobody wants to see the old one.
    pub fn tell(&mut self, at: f64, playing: bool, busy: bool) {
        self.playing = playing;
        self.goal = self
            .goal
            .filter(|left| busy && *left > 0)
            .map(|left| left - 1);
        if self.goal.is_none() {
            self.at = at;
        }
    }
    /// It is where it was sent.
    pub fn settled(&self) -> bool {
        self.goal.is_none()
    }
    /// Sends it to a share of its length, and says which second that is.
    pub fn seek(&mut self, share: f32) -> f64 {
        self.at = f64::from(share.clamp(0., 1.)) * self.length;
        self.goal = Some(PATIENCE);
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

/// What a person asked for and the other process has not heard yet. Of each kind only the last counts, so that a knob
/// that is dragged leaves no queue behind.
#[derive(Default)]
pub struct Want {
    pub play: Option<bool>,
    pub mute: Option<bool>,
    pub seek: Option<f64>,
}
impl Want {
    /// One seek at a time, or none would ever arrive.
    pub fn next(&mut self, busy: bool) -> Ask {
        let play = self.play.take();
        let play = play.map(|on| if on { Act::Play } else { Act::Pause });
        let act = play.or_else(|| self.mute.take().map(Act::Mute));
        let act = act.or_else(|| {
            let seek = if busy { None } else { self.seek.take() };
            seek.map(Act::Seek)
        });
        act.map_or(Ask::Now, Ask::Act)
    }
    pub fn any(&self) -> bool {
        self.play.is_some() || self.mute.is_some() || self.seek.is_some()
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
        clock.tell(10., true, false);
        assert_eq!(clock.seek(0.5), 50.);
        assert!(!clock.settled());
        clock.tell(10.1, true, true);
        assert_eq!(clock.at, 50.);
        clock.tell(50.1, true, false);
        assert_eq!(clock.at, 50.1);
        assert!(clock.settled());
        clock.tell(51., false, false);
        assert_eq!((clock.at, clock.playing), (51., false));
        // One that never arrives is believed in the end.
        clock.seek(0.02);
        for _ in 0..=PATIENCE {
            clock.tell(51., false, true);
        }
        assert_eq!(clock.at, 51.);
    }

    #[test]
    fn a_length_that_nobody_knows_is_no_place() {
        let mut clock = Clock::new(0.);
        assert_eq!(clock.seek(0.5), 0.);
        clock.tell(9., true, false);
        assert_eq!(clock.share(), 0.);
    }

    #[test]
    fn only_the_last_wish_of_a_kind_is_told_and_one_seek_at_a_time() {
        let mut want = Want {
            play: Some(false),
            mute: Some(true),
            seek: Some(1.),
        };
        want.seek = Some(2.);
        assert_eq!(want.next(true), Ask::Act(Act::Pause));
        assert_eq!(want.next(true), Ask::Act(Act::Mute(true)));
        assert_eq!(want.next(true), Ask::Now);
        assert!(want.any());
        assert_eq!(want.next(false), Ask::Act(Act::Seek(2.)));
        assert_eq!(want.next(false), Ask::Now);
        assert!(!want.any());
    }
}
