//! Remotes and their buckets, over the window's blur where it has one.
use super::{
    carry,
    tone::Tone,
    widget::{self, SMALL, col, icon, row},
};
use crate::{
    contract::Remote,
    finder::{Catalog, Finder},
    press::{named, named_by},
    state::{place::Place, preset, text},
};
use gpui::{prelude::*, *};
use gpui_component::{
    menu::{ContextMenuExt, PopupMenuItem},
    tooltip::Tooltip,
};

pub const WIDTH: Pixels = px(212.);
/// The height of the bar at the top. Beside the toolbar it holds the traffic lights or the menu button.
pub const BAR: Pixels = px(52.);

impl Finder {
    pub fn view_sidebar(&self, window: &Window, tone: Tone, cx: &mut Context<Self>) -> Div {
        let list = self
            .remote
            .iter()
            .map(|remote| {
                self.view_remote(remote, window, tone, cx)
                    .into_any_element()
            })
            .collect::<Vec<_>>();
        let warning = self
            .status
            .iter()
            .flat_map(|status| &status.warning)
            .map(|warning| text::app_warning(*warning))
            .collect::<Vec<_>>();
        col()
            .w(WIDTH)
            .h_full()
            .flex_none()
            .bg(tone.sidebar)
            .border_r_1()
            .border_color(tone.line)
            .child(
                self.handle(row().h(BAR).w_full().flex_none().pl(px(12.)), window)
                    .children(self.view_main(tone, cx)),
            )
            .child(
                row()
                    .px(px(16.))
                    .pb(px(4.))
                    .justify_between()
                    .text_size(SMALL)
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(tone.dim)
                    .child("Remotes")
                    .child(
                        div()
                            .id("add-remote")
                            .debug_selector(|| "add-remote".into())
                            .p(px(3.))
                            .rounded(px(5.))
                            .hover(move |d| d.bg(tone.hover))
                            .tooltip(|window, cx| Tooltip::new("Add a remote").build(window, cx))
                            .child(icon("plus", 13., tone.dim))
                            .on_click(cx.listener(|this, _, window, cx| {
                                if !this.dead {
                                    this.new_remote(window, cx)
                                }
                            })),
                    ),
            )
            .child(
                div()
                    .id("remote-list")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .px(px(8.))
                    .children(list),
            )
            .children(self.view_offer(tone, cx))
            .when(!warning.is_empty(), |d| {
                d.child(
                    row()
                        .items_start()
                        .gap(px(6.))
                        .p(px(12.))
                        .border_t_1()
                        .border_color(tone.line)
                        .text_size(SMALL)
                        .text_color(tone.dim)
                        .child(icon("warning", 13., tone.caution))
                        .child(col().flex_1().min_w_0().gap(px(6.)).children(warning)),
                )
            })
    }

    fn view_remote(
        &self,
        remote: &Remote,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Div {
        let id = remote.id().to_owned();
        let here = self.place().filter(|place| place.remote == id);
        let root = here.is_some_and(|place| place.bucket.is_none());
        let open = self.expanded.contains(&id);
        let broken = matches!(remote, Remote::Broken { .. });
        let line = |active: bool| {
            row()
                .h(px(28.))
                .gap(px(6.))
                .rounded(px(6.))
                .when(active, |d| d.bg(tone.text.opacity(0.12)))
        };
        let toggle = id.clone();
        let target = id.clone();
        let menu = id.clone();
        let name = widget::fitted(remote.name(), widget::TEXT, WIDTH - px(84.), window);
        let detail = match remote {
            Remote::Broken { detail, .. } => Some(SharedString::from(detail.clone())),
            Remote::Ready { warning, .. } => warning
                .first()
                .map(|warning| text::remote_warning(*warning).into()),
        };
        let finder = cx.entity();
        let head = line(root)
            .id(named("remote", &id))
            .debug_selector(|| format!("remote-{}", remote.name()))
            .px(px(4.))
            .child(
                div()
                    .id("expand")
                    .p(px(3.))
                    .when(!broken, |d| {
                        d.child(icon(
                            if open {
                                "chevron-down"
                            } else {
                                "chevron-right"
                            },
                            10.,
                            tone.dim,
                        ))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.expand(&toggle, cx)
                        }))
                    })
                    .when(broken, |d| d.w(px(16.))),
            )
            .child(icon("server", 15., tone.glyph))
            .child(div().flex_1().min_w_0().child(name))
            .children(detail.map(|detail| {
                div()
                    .id("warning")
                    .child(icon(
                        "warning",
                        13.,
                        if broken { tone.danger } else { tone.caution },
                    ))
                    .tooltip(move |window, cx| Tooltip::new(detail.clone()).build(window, cx))
            }))
            .on_click(cx.listener(move |this, _, window, cx| {
                window.focus(&this.focus);
                if broken {
                    this.ask_remove(&target, cx)
                } else {
                    this.go(Place::remote(&target), cx)
                }
            }));
        // The menu keeps its state by its parent's name.
        let head = div()
            .id(named("menu", &id))
            .child(head.context_menu(move |list, _, _| {
                let run = |act: fn(&mut Finder, &str, &mut Window, &mut Context<Finder>)| {
                    let (finder, id) = (finder.clone(), menu.clone());
                    move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
                        finder.update(cx, |this, cx| act(this, &id, window, cx))
                    }
                };
                list.item(
                    PopupMenuItem::new("Edit…")
                        .disabled(broken)
                        .on_click(run(|this, id, window, cx| this.edit_remote(id, window, cx))),
                )
                .item(
                    PopupMenuItem::new("Reload Buckets")
                        .disabled(broken)
                        .on_click(run(|this, id, _, cx| this.load_bucket(id, cx))),
                )
                .separator()
                .item(
                    PopupMenuItem::new("Remove…")
                        .on_click(run(|this, id, _, cx| this.ask_remove(id, cx))),
                )
            }));
        let note = |text: String, color: Hsla| {
            div()
                .pl(px(30.))
                .py(px(3.))
                .text_size(SMALL)
                .text_color(color)
                .child(text)
        };
        let body = if !open || broken {
            Vec::new()
        } else {
            match self.catalog.get(&id) {
                Some(Catalog::Ready(bucket)) if bucket.is_empty() => {
                    vec![note("No buckets".into(), tone.dim).into_any_element()]
                }
                Some(Catalog::Ready(bucket)) => bucket
                    .iter()
                    .map(|bucket| {
                        let label = bucket.name.clone();
                        let place = Place::bucket(&id, &bucket.name);
                        let active =
                            here.is_some_and(|here| here.bucket.as_deref() == Some(&bucket.name));
                        let name =
                            widget::fitted(&bucket.name, widget::TEXT, WIDTH - px(76.), window);
                        let lands = self.lands(&place, window, cx);
                        let line = line(active)
                            .id(named_by("bucket", Some(&place)))
                            .debug_selector(|| format!("bucket-{label}"));
                        carry::target(line, place.clone(), None, cx)
                            .when(lands, |d| d.bg(tone.accent.opacity(0.28)))
                            .pl(px(28.))
                            .pr(px(6.))
                            .child(icon("bucket", 15., tone.glyph))
                            .child(div().flex_1().min_w_0().child(name))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                window.focus(&this.focus);
                                this.go(place.clone(), cx)
                            }))
                            .into_any_element()
                    })
                    .collect(),
                Some(Catalog::Failed(why)) => {
                    vec![note(why.clone(), tone.danger).into_any_element()]
                }
                Some(Catalog::Denied) => {
                    let word = preset::word();
                    let act = div()
                        .id(named("name-bucket", &id))
                        .debug_selector(|| format!("name-bucket-{}", remote.name()))
                        .ml(px(30.))
                        .pb(px(4.))
                        .text_size(SMALL)
                        .text_color(tone.accent)
                        .cursor_pointer()
                        .hover(|d| d.underline())
                        .child(word.name_bucket.as_str())
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.edit_remote(&id, window, cx)
                        }));
                    vec![
                        note(word.list_denied.clone(), tone.dim).into_any_element(),
                        act.into_any_element(),
                    ]
                }
                _ => vec![note("Loading…".into(), tone.dim).into_any_element()],
            }
        };
        col().child(head).children(body)
    }
}
