//! View Options: only what makes a difference in the view on screen.
use super::{
    tone::Tone,
    widget::{SMALL, col, icon, part, row},
};
use crate::{
    contract::{GroupField, IconSize, SortField, SortOrder, ViewMode},
    finder::Finder,
};
use gpui::{prelude::*, *};
use gpui_component::checkbox::Checkbox;

impl Finder {
    pub fn toggle_option(&mut self, cx: &mut Context<Self>) {
        self.choosing = !self.choosing;
        cx.notify();
    }

    pub fn view_option(&self, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        if !self.choosing {
            return None;
        }
        let style = self.style;
        let shape = self.shape();
        let line = |name: &'static str, body: Div| {
            col()
                .gap(px(5.))
                .child(div().text_size(SMALL).text_color(tone.dim).child(name))
                .child(body.gap(px(5.)))
        };
        macro_rules! choice {
            ($now:expr, $change:ident, $($id:literal $name:literal => $value:expr),* $(,)?) => {
                row().flex_wrap()$(.child(
                    part($id, $name, $now == $value, tone)
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.restyle(|style| style.$change = $value, cx)
                        })),
                ))*
            };
        }
        let sorted = self.location().is_some().then(|| {
            let mut field = row().flex_wrap();
            for (id, name, value) in [
                ("sort-name", "Name", SortField::Name),
                ("sort-kind", "Kind", SortField::Kind),
                ("sort-modified", "Date", SortField::Modified),
                ("sort-size", "Size", SortField::Size),
            ] {
                field = field.child(
                    part(id, name, style.field == value, tone)
                        .on_click(cx.listener(move |this, _, _, cx| this.sort_by(value, cx))),
                );
            }
            [
                line(
                    "Group by",
                    choice!(style.group, group,
                        "group-none" "None" => GroupField::None,
                        "group-name" "Name" => GroupField::Name,
                        "group-kind" "Kind" => GroupField::Kind,
                        "group-modified" "Date" => GroupField::Modified,
                        "group-size" "Size" => GroupField::Size,
                    ),
                ),
                line("Sort by", field),
                line(
                    "Direction",
                    choice!(style.order, order,
                        "sort-up" "Ascending" => SortOrder::Ascending,
                        "sort-down" "Descending" => SortOrder::Descending,
                    ),
                ),
            ]
        });
        let icons = (shape == ViewMode::Icon).then(|| {
            [
                line(
                    "Icon size",
                    choice!(style.icon_size, icon_size,
                        "size-small" "Small" => IconSize::Small,
                        "size-medium" "Medium" => IconSize::Medium,
                        "size-large" "Large" => IconSize::Large,
                    ),
                ),
                div().debug_selector(|| "item-info".into()).child(
                    Checkbox::new("item-info")
                        .label("Show item info")
                        .checked(style.item_info)
                        .on_click(cx.listener(|this, on: &bool, _, cx| {
                            let on = *on;
                            this.restyle(|style| style.item_info = on, cx)
                        })),
                ),
            ]
        });
        let detail = (shape == ViewMode::Column).then(|| {
            div().debug_selector(|| "detail".into()).child(
                Checkbox::new("detail")
                    .label("Show details of the selected file")
                    .checked(style.detail)
                    .on_click(cx.listener(|this, on: &bool, _, cx| {
                        let on = *on;
                        this.restyle(|style| style.detail = on, cx)
                    })),
            )
        });
        let none = sorted.is_none() && icons.is_none() && detail.is_none();
        Some(
            col()
                .debug_selector(|| "view-option".into())
                .occlude()
                .absolute()
                .top(px(10.))
                .right(px(18.))
                .w(px(312.))
                .p(px(14.))
                .gap(px(12.))
                .rounded(px(10.))
                .bg(tone.sheet)
                .border_1()
                .border_color(tone.line)
                .shadow_lg()
                .child(
                    row()
                        .justify_between()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child("View Options")
                        .child(
                            div()
                                .id("close-option")
                                .debug_selector(|| "close-option".into())
                                .p(px(4.))
                                .rounded(px(5.))
                                .hover(move |d| d.bg(tone.hover))
                                .child(icon("close", 12., tone.dim))
                                .on_click(cx.listener(|this, _, _, cx| this.toggle_option(cx))),
                        ),
                )
                .children(icons.into_iter().flatten())
                .children(detail)
                .children(sorted.into_iter().flatten())
                .when(none, |d| {
                    d.child(
                        div()
                            .text_color(tone.dim)
                            .child("A list of buckets has nothing to choose here."),
                    )
                }),
        )
    }
}
