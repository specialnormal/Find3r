//! The window's own buttons, and the empty bar that moves it. A Mac draws the first itself, so there are none here.
//! On Windows nothing here handles a click: GPUI tells the system which part is which, and the system does the rest,
//! with the choice of layouts over the middle button. On Linux nobody else does, so there the window answers itself,
//! also at its edges, unless the desktop has put a frame of its own around it.
use super::{
    menu::{Kind, Trigger},
    sidebar::BAR,
    tone::Tone,
    widget::{icon, row},
};
use crate::{action::Close, finder::Finder, host::Host};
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
        let host = self.outside.host;
        let (windows, linux) = (host == Host::Windows, host == Host::Linux);
        let drag = self.outside.drag.clone();
        bar.relative().child(
            div()
                .id("title-bar")
                .absolute()
                .inset_0()
                .when(windows, |d| d.window_control_area(WindowControlArea::Drag))
                .when(windows && !window.is_maximized(), |d| d.top(EDGE))
                .on_mouse_down(MouseButton::Left, move |event, window, _| {
                    match event.click_count {
                        2 if linux => window.zoom_window(),
                        2 => window.titlebar_double_click(),
                        _ => drag(window),
                    }
                }),
        )
    }

    /// The button for what a Mac has in its menu bar. It stands where the traffic lights would.
    pub(super) fn view_main(&self, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        self.outside.host.draws_caption().then(|| {
            let trigger = Trigger::plain("menu", "menu", "Menu", tone);
            self.with_menu(trigger, Kind::Main, true, cx)
        })
    }

    /// Whether the buttons are the window's own to draw.
    pub(super) fn has_caption(&self, window: &Window) -> bool {
        let host = self.outside.host;
        host.draws_caption() && !(host == Host::Linux && (self.outside.framed)(window))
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
        use WindowControlArea as Area;
        let linux = self.outside.host == Host::Linux;
        self.has_caption(window).then(|| {
            row()
                .absolute()
                .top_0()
                .right_0()
                .h(BAR)
                .child(
                    button("minimize", "window-minimize", Area::Min, back, front)
                        .when(linux, |d| {
                            d.on_click(|_, window, _| window.minimize_window())
                        }),
                )
                .child(
                    button("maximize", size, Area::Max, back, front)
                        .when(linux, |d| d.on_click(|_, window, _| window.zoom_window())),
                )
                .child(
                    button(
                        "close-window",
                        "window-close",
                        Area::Close,
                        tone.leave,
                        tone.on_accent,
                    )
                    .when(linux, |d| {
                        d.on_click(|_, window, cx| window.dispatch_action(Box::new(Close), cx))
                    }),
                )
        })
    }

    /// The edges by which a window without a frame is made larger or smaller.
    pub(super) fn view_edge(&self, window: &Window) -> Vec<Stateful<Div>> {
        if self.outside.host != Host::Linux || !self.has_caption(window) || window.is_maximized() {
            return Vec::new();
        }
        let edge = |id: &'static str, cursor, edge| {
            div()
                .id(id)
                .debug_selector(|| id.into())
                .absolute()
                .occlude()
                .cursor(cursor)
                .on_mouse_down(MouseButton::Left, move |_, window, _| {
                    window.start_window_resize(edge)
                })
        };
        use CursorStyle::{
            ResizeLeftRight as Wide, ResizeUpDown as Tall, ResizeUpLeftDownRight as Fall,
            ResizeUpRightDownLeft as Rise,
        };
        // The corners come last and lie over the ends of the sides.
        vec![
            edge("edge-top", Tall, ResizeEdge::Top)
                .top_0()
                .left_0()
                .right_0()
                .h(EDGE),
            edge("edge-bottom", Tall, ResizeEdge::Bottom)
                .bottom_0()
                .left_0()
                .right_0()
                .h(EDGE),
            edge("edge-left", Wide, ResizeEdge::Left)
                .left_0()
                .top_0()
                .bottom_0()
                .w(EDGE),
            edge("edge-right", Wide, ResizeEdge::Right)
                .right_0()
                .top_0()
                .bottom_0()
                .w(EDGE),
            edge("edge-top-left", Fall, ResizeEdge::TopLeft)
                .top_0()
                .left_0()
                .size(EDGE * 2.),
            edge("edge-top-right", Rise, ResizeEdge::TopRight)
                .top_0()
                .right_0()
                .size(EDGE * 2.),
            edge("edge-bottom-left", Rise, ResizeEdge::BottomLeft)
                .bottom_0()
                .left_0()
                .size(EDGE * 2.),
            edge("edge-bottom-right", Fall, ResizeEdge::BottomRight)
                .bottom_0()
                .right_0()
                .size(EDGE * 2.),
        ]
    }
}
