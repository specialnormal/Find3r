//! The window's own buttons, and the empty bar that moves it. A Mac draws the first itself, so there are none here.
//! On Windows nothing here handles a click: GPUI tells the system which part is which, and the system does the rest,
//! with the choice of layouts over the middle button.
use super::{
    menu::{Kind, Trigger},
    sidebar::BAR,
    tone::Tone,
    widget::{icon, row},
};
use crate::{finder::Finder, host::Host};
use gpui::{prelude::*, *};

const BUTTON: Pixels = px(46.);
/// All three.
pub const WIDTH: Pixels = px(138.);
/// The upper edge changes the height of a window that is not maximized. The bar would hide it.
const EDGE: Pixels = px(4.);

impl Finder {
    /// Lets the empty parts of a bar move the window. Comes before the bar's other children, which have to occlude it:
    /// for the system, a place belongs to the bar as long as the bar is under the pointer.
    pub(super) fn handle(&self, bar: Div, window: &Window) -> Div {
        let windows = self.outside.host == Host::Windows;
        let drag = self.outside.drag.clone();
        bar.relative().child(
            div()
                .id("title-bar")
                .absolute()
                .inset_0()
                .when(windows, |d| d.window_control_area(WindowControlArea::Drag))
                .when(windows && !window.is_maximized(), |d| d.top(EDGE))
                .on_mouse_down(MouseButton::Left, move |event, window, _| {
                    if event.click_count == 2 {
                        window.titlebar_double_click();
                    } else {
                        drag();
                    }
                }),
        )
    }

    /// The button for what a Mac has in its menu bar. It stands where the traffic lights would.
    pub(super) fn view_main(&self, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        (self.outside.host == Host::Windows).then(|| {
            let trigger = Trigger::plain("menu", "menu", "Menu", tone);
            self.with_menu(trigger, Kind::Main, true, cx)
        })
    }

    /// Minimize, maximize and close. They stay in reach while a question covers the rest.
    pub(super) fn view_caption(&self, window: &Window, tone: Tone) -> Option<Div> {
        let button = |id: &'static str, name: &str, area, back: Hsla, front: Hsla| {
            row()
                .id(id)
                .group(id)
                .debug_selector(|| id.into())
                .occlude()
                .window_control_area(area)
                .justify_center()
                .w(BUTTON)
                .h_full()
                .hover(move |d| d.bg(back))
                .active(move |d| d.bg(back.opacity(0.8)))
                .child(icon(name, 10., tone.text).group_hover(id, move |d| d.text_color(front)))
        };
        let size = if window.is_maximized() {
            "window-restore"
        } else {
            "window-maximize"
        };
        let (back, front) = (tone.hover, tone.text);
        use WindowControlArea::{Close, Max, Min};
        (self.outside.host == Host::Windows).then(|| {
            row()
                .absolute()
                .top_0()
                .right_0()
                .h(BAR)
                .child(button("minimize", "window-minimize", Min, back, front))
                .child(button("maximize", size, Max, back, front))
                .child(button(
                    "close-window",
                    "window-close",
                    Close,
                    tone.leave,
                    tone.on_accent,
                ))
        })
    }
}
