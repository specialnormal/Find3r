//! Rows on their way: what follows the pointer, and the places that take them.
use super::{
    tone::Tone,
    widget::{self, icon, picture, row},
};
use crate::{
    carry::Load,
    finder::Finder,
    press::Spot,
    state::{carry::Verb, place::Place},
};
use gpui::{prelude::*, *};
use std::rc::Rc;

/// Follows the pointer and says what letting go here does.
pub struct Ghost {
    finder: Entity<Finder>,
    /// GPUI draws this at the corner of the dragged row. The label belongs beside the pointer.
    grip: Point<Pixels>,
}
impl Render for Ghost {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tone = Tone::of(cx);
        let finder = self.finder.read(cx);
        let base = div().pl(self.grip.x + px(14.)).pt(self.grip.y + px(12.));
        let Some(carry) = &finder.carry else {
            return base;
        };
        let what = match &carry.name {
            Some(name) => widget::fitted(name, widget::TEXT, px(180.), window),
            None => widget::count(carry.count, "item").into(),
        };
        let aim = finder.aimed(finder.outside.host.copies(window.modifiers()));
        let text = match aim {
            Some((to, verb)) => {
                let verb = match verb {
                    Verb::Copy => "Copy",
                    Verb::Move => "Move",
                };
                let to = to.title().unwrap_or_default();
                let to = widget::fitted(&to, widget::TEXT, px(180.), window);
                format!("{verb} {what} to “{to}”")
            }
            None => what.to_string(),
        };
        base.child(
            row()
                .debug_selector(|| "ghost".into())
                .flex_none()
                .gap(px(6.))
                .px(px(10.))
                .h(px(28.))
                .rounded(px(8.))
                .border_1()
                .border_color(tone.line)
                .bg(tone.sheet)
                .shadow_md()
                .whitespace_nowrap()
                .text_size(widget::TEXT)
                .text_color(tone.text)
                .child(picture("file", 16.))
                .when(matches!(aim, Some((_, Verb::Copy))), |d| {
                    d.child(icon("plus", 12., tone.glyph))
                })
                .child(text),
        )
    }
}

/// A row that can be dragged.
pub fn source(element: Stateful<Div>, spot: Rc<Spot>, cx: &mut Context<Finder>) -> Stateful<Div> {
    let finder = cx.entity();
    element.on_drag(Load, move |_, grip, _, cx| {
        finder.update(cx, |this, cx| this.lift(&spot, cx));
        let finder = finder.clone();
        cx.new(|_| Ghost { finder, grip })
    })
}

/// A place that takes rows. One that is a row itself counts only where its pane shows it.
pub fn target(
    element: Stateful<Div>,
    place: Place,
    pane: Option<usize>,
    cx: &mut Context<Finder>,
) -> Stateful<Div> {
    let to = place.clone();
    element
        .on_drag_move(
            cx.listener(move |this, event: &DragMoveEvent<Load>, _, cx| {
                let at = event.event.position;
                if event.bounds.contains(&at) && pane.is_none_or(|pane| this.sighted(pane, at)) {
                    let takes = pane.is_none_or(|pane| this.takes(pane));
                    this.hover(takes.then(|| place.clone()), cx);
                }
            }),
        )
        .on_drop(cx.listener(move |this, _: &Load, window, cx| {
            let copy = this.outside.host.copies(window.modifiers());
            this.let_go(&to, copy, cx)
        }))
}

impl Finder {
    /// Whether the folders in a pane take what is dropped on them. One of a copy may be gone by now.
    pub fn takes(&self, at: usize) -> bool {
        !self.pane[at].listing.is_copy()
    }
    /// Rows that would land here are over it now.
    pub(super) fn lands(&self, place: &Place, window: &Window, cx: &App) -> bool {
        let copy = self.outside.host.copies(window.modifiers());
        cx.has_active_drag() && matches!(self.aimed(copy), Some((over, _)) if over == place)
    }
}
