//! Small pieces shared by every part of the window.
use super::tone::Tone;
use crate::{host::Host, state::label};
use gpui::{prelude::*, *};
use gpui_component::{
    input::{Input, InputState},
    tooltip::Tooltip,
};

pub const TEXT: Pixels = px(13.);
pub const SMALL: Pixels = px(11.);
/// The font of a text file. Every copy of the system has it. Linux has a name for whichever it is.
pub const CODE: &str = Host::OWN.name("Menlo", "Consolas", "monospace");

pub fn row() -> Div {
    div().flex().flex_row().items_center()
}
pub fn col() -> Div {
    div().flex().flex_col()
}

pub fn icon(name: &str, size: f32, color: Hsla) -> Svg {
    svg()
        .path(SharedString::from(format!("icons/{name}.svg")))
        .size(px(size))
        .flex_none()
        .text_color(color)
}
/// A full-color picture such as a folder.
pub fn picture(name: &str, size: f32) -> Img {
    img(SharedString::from(format!("icons/{name}-color.svg")))
        .size(px(size))
        .flex_none()
}

/// What a test finds a button by. A disabled one goes by another name, so that nobody presses it unawares.
pub(super) fn found(id: &str, enabled: bool) -> String {
    format!("{id}{}", if enabled { "" } else { " off" })
}

/// A toolbar button. A disabled one keeps its tooltip but ignores clicks.
pub fn tool(
    id: &'static str,
    name: &str,
    hint: &'static str,
    enabled: bool,
    active: bool,
    tone: Tone,
    click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    row()
        .id(id)
        .debug_selector(|| found(id, enabled))
        .flex_none()
        .justify_center()
        .w(px(32.))
        .h(px(28.))
        .rounded(px(7.))
        .when(active, |d| d.bg(tone.idle))
        .when(enabled, |d| {
            d.hover(move |d| d.bg(tone.hover)).on_click(click)
        })
        // Otherwise the press would start moving the window.
        .occlude()
        .tooltip(move |window, cx| Tooltip::new(hint).build(window, cx))
        .child(icon(
            name,
            17.,
            if enabled {
                tone.text
            } else {
                tone.dim.opacity(0.45)
            },
        ))
}

#[derive(Clone, Copy, PartialEq)]
pub enum Weight {
    Plain,
    Main,
    Danger,
}
pub fn button(
    id: impl Into<ElementId>,
    text: impl Into<SharedString>,
    weight: Weight,
    enabled: bool,
    tone: Tone,
    click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let (back, front) = match weight {
        Weight::Plain => (tone.field, tone.text),
        Weight::Main => (tone.accent, tone.on_accent),
        Weight::Danger => (tone.danger, tone.on_accent),
    };
    let id = id.into();
    let name = id.to_string();
    row()
        .id(id)
        .debug_selector(|| found(&name, enabled))
        .flex_none()
        .justify_center()
        .h(px(26.))
        .min_w(px(72.))
        .px(px(14.))
        .rounded(px(7.))
        .border_1()
        .border_color(tone.line)
        .bg(back)
        .text_color(front)
        .text_size(TEXT)
        .child(text.into())
        .map(|d| {
            if enabled {
                d.hover(|d| d.opacity(0.88)).on_click(click)
            } else {
                d.opacity(0.45)
            }
        })
}

/// Hears whether it is on from now on.
type Turn = Box<dyn Fn(&bool, &mut Window, &mut App)>;
/// A setting that applies at once: its words, and a switch at the far end. The whole line can be pressed, and the keyboard
/// reaches it, which it does not with the switch of `gpui_component`.
#[derive(IntoElement)]
pub struct Switch {
    id: &'static str,
    text: SharedString,
    on: bool,
    enabled: bool,
    tone: Tone,
    turn: Turn,
}
pub fn switch(
    id: &'static str,
    text: impl Into<SharedString>,
    on: bool,
    enabled: bool,
    tone: Tone,
    turn: impl Fn(&bool, &mut Window, &mut App) + 'static,
) -> Switch {
    Switch {
        id,
        text: text.into(),
        on,
        enabled,
        tone,
        turn: Box::new(turn),
    }
}
impl RenderOnce for Switch {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let Self {
            id, on, tone, turn, ..
        } = self;
        let focus = window
            .use_keyed_state(id, cx, |_, cx| cx.focus_handle())
            .read(cx)
            .clone();
        let focused = focus.is_focused(window);
        // Inside, because a scrolled sheet cuts off what stands out of it.
        let edge = div()
            .absolute()
            .inset_0()
            .rounded_full()
            .map(|d| if focused { d.border_2() } else { d.border_1() })
            .border_color(match (focused, on) {
                (true, _) => tone.text,
                (false, true) => tone.accent,
                (false, false) => tone.dim,
            });
        let track = row()
            .flex_none()
            .w(px(28.))
            .h(px(16.))
            .my(px(-1.5))
            .p(px(2.))
            .relative()
            .rounded_full()
            .bg(if on { tone.accent } else { tone.idle })
            .when(on, |d| d.justify_end())
            .when(!self.enabled, |d| d.opacity(0.45))
            .child(
                div()
                    .size(px(12.))
                    .rounded_full()
                    .bg(tone.on_accent)
                    .shadow_sm(),
            )
            .child(edge);
        row()
            .id(id)
            .debug_selector(|| id.into())
            .gap(px(12.))
            // As low as a line of text, for all settings have to fit the smallest window.
            .line_height(relative(1.))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .when(!self.enabled, |d| d.text_color(tone.dim))
                    .child(self.text),
            )
            .child(track)
            .when(self.enabled, |d| {
                d.track_focus(&focus.tab_stop(true))
                    // A press does not take the focus from where it is.
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_click(move |_, window, cx| turn(&!on, window, cx))
            })
    }
}

/// One choice of a few that stand side by side.
pub fn part(id: &'static str, text: &'static str, on: bool, tone: Tone) -> Stateful<Div> {
    row()
        .id(id)
        .debug_selector(|| id.into())
        .flex_none()
        .justify_center()
        .h(px(22.))
        .px(px(9.))
        .rounded(px(6.))
        .border_1()
        .text_size(px(12.))
        .map(|d| {
            if on {
                d.bg(tone.accent)
                    .border_color(tone.accent)
                    .text_color(tone.on_accent)
            } else {
                d.bg(tone.field)
                    .border_color(tone.line)
                    .text_color(tone.text)
                    .hover(move |d| d.bg(tone.hover))
            }
        })
        .child(text)
}

pub fn field(text: &'static str, input: &Entity<InputState>, able: bool, tone: Tone) -> Div {
    labeled(
        text,
        div()
            .rounded(px(6.))
            .bg(tone.field)
            .child(Input::new(input).h(px(28.)).text_size(TEXT).disabled(!able)),
        tone,
    )
}
pub fn labeled(text: &'static str, body: impl IntoElement, tone: Tone) -> Div {
    row()
        .gap(px(10.))
        .child(
            div()
                .w(px(108.))
                .flex_none()
                .text_right()
                .text_color(tone.dim)
                .child(text),
        )
        .child(
            div()
                .debug_selector(|| format!("field-{text}"))
                .flex_1()
                .min_w_0()
                .child(body),
        )
}

/// A name in one line, cut in the middle to `room`.
pub fn fitted(name: &str, size: Pixels, room: Pixels, window: &Window) -> SharedString {
    let style = window.text_style();
    let system = window.text_system();
    let width = |text: &str| {
        let run = TextRun {
            len: text.len(),
            font: style.font(),
            color: style.color,
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        f32::from(
            system
                .shape_line(SharedString::from(text.to_owned()), size, &[run], None)
                .width,
        )
    };
    label::fit(name, room.into(), width).into()
}

/// The card and dimmed window behind every question.
pub fn sheet(width: f32, tone: Tone) -> Div {
    col()
        .occlude()
        .w(px(width))
        .max_w_full()
        .p(px(20.))
        .gap(px(12.))
        .rounded(px(12.))
        .bg(tone.sheet)
        .border_1()
        .border_color(tone.line)
        .shadow_xl()
        .text_size(TEXT)
        .text_color(tone.text)
}
pub fn scrim(tone: Tone) -> Div {
    row()
        .occlude()
        .absolute()
        .inset_0()
        .justify_center()
        .bg(tone.scrim)
}

pub fn bar(value: f32, tone: Tone) -> Div {
    div()
        .w_full()
        .h(px(5.))
        .rounded_full()
        .bg(tone.hover)
        .child(
            div()
                .h_full()
                .rounded_full()
                .bg(tone.accent)
                .w(relative(value.clamp(0., 1.))),
        )
}

/// Decimal units, as Finder shows them.
pub fn size(byte: u64) -> String {
    const UNIT: [&str; 6] = ["bytes", "KB", "MB", "GB", "TB", "PB"];
    if byte == 1 {
        return "1 byte".into();
    }
    if byte < 1000 {
        return format!("{byte} bytes");
    }
    let mut value = byte as f64;
    let mut unit = 0;
    while value >= 999.5 && unit + 1 < UNIT.len() {
        value /= 1000.;
        unit += 1;
    }
    let digit = if unit < 2 || value >= 99.5 {
        0
    } else if unit == 2 {
        1
    } else {
        2
    };
    let value = format!("{value:.digit$}");
    // Finder says 48 MB, not 48.0 MB.
    let value = match value.split_once('.') {
        Some((whole, part)) if part.bytes().all(|digit| digit == b'0') => whole,
        Some(_) => value.trim_end_matches('0'),
        None => &value,
    };
    format!("{value} {}", UNIT[unit])
}

/// 42000 reads as 42,000.
pub fn number(value: u64) -> String {
    let digit = value.to_string();
    let mut text = String::new();
    for (at, c) in digit.chars().enumerate() {
        if at > 0 && (digit.len() - at).is_multiple_of(3) {
            text.push(',');
        }
        text.push(c);
    }
    text
}
pub fn count(value: u64, one: &str) -> String {
    format!(
        "{} {one}{}",
        number(value),
        if value == 1 { "" } else { "s" }
    )
}

#[cfg(test)]
mod test {
    use super::{count, number, size};

    #[test]
    fn sizes_read_like_finder() {
        let read: Vec<_> = [0, 1, 999, 1_000, 40_600, 999_999, 1_240_000, 5_368_709_120]
            .map(size)
            .into();
        assert_eq!(
            read,
            [
                "0 bytes",
                "1 byte",
                "999 bytes",
                "1 KB",
                "41 KB",
                "1 MB",
                "1.2 MB",
                "5.37 GB"
            ]
        );
    }

    #[test]
    fn counts_are_grouped_and_plural() {
        assert_eq!(count(1, "item"), "1 item");
        assert_eq!(count(42_000, "item"), "42,000 items");
        assert_eq!(number(1_234_567), "1,234,567");
    }
}
