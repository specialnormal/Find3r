//! Finder's colors in light and dark.
use crate::host::Host;
use gpui::{App, Hsla, Rgba, px, rgba};
use gpui_component::{ActiveTheme, Theme};

#[derive(Clone, Copy)]
pub struct Tone {
    pub content: Hsla,
    pub stripe: Hsla,
    /// Translucent on a Mac, where the window's blur shows through.
    pub sidebar: Hsla,
    pub bar: Hsla,
    pub sheet: Hsla,
    pub field: Hsla,
    pub text: Hsla,
    pub dim: Hsla,
    pub line: Hsla,
    pub hover: Hsla,
    pub accent: Hsla,
    pub on_accent: Hsla,
    /// The accent for small icons, which need more contrast than a filled shape.
    pub glyph: Hsla,
    /// Selection while the window or the list is not focused.
    pub idle: Hsla,
    /// The way to the next column. Weaker than a selection, stronger than nothing.
    pub trail: Hsla,
    pub danger: Hsla,
    pub caution: Hsla,
    pub scrim: Hsla,
    /// Behind the button that closes a window on Windows.
    pub leave: Hsla,
}

fn color(value: u32) -> Hsla {
    let color: Rgba = rgba(value);
    color.into()
}

impl Tone {
    pub fn of(cx: &App) -> Self {
        if cx.theme().mode.is_dark() {
            Self {
                content: color(0x1e1e1fff),
                stripe: color(0x272728ff),
                sidebar: color(Host::OWN.pick(0x2a2a2de0, 0x2a2a2dff)),
                bar: color(0x2a2a2cff),
                sheet: color(0x2f2f32ff),
                field: color(0x1b1b1cff),
                text: color(0xe8e8eaff),
                dim: color(0x9d9da3ff),
                line: color(0xffffff1c),
                hover: color(0xffffff14),
                accent: color(0x0a5fd8ff),
                on_accent: color(0xffffffff),
                glyph: color(0x6cabffff),
                idle: color(0x48484bff),
                trail: color(0x5b9dff40),
                danger: color(0xff5f57ff),
                caution: color(0xffc25cff),
                scrim: color(0x00000066),
                leave: color(0xc42b1cff),
            }
        } else {
            Self {
                content: color(0xffffffff),
                stripe: color(0xf4f5f6ff),
                sidebar: color(Host::OWN.pick(0xeeeef2e0, 0xeeeef2ff)),
                bar: color(0xf8f8f9ff),
                sheet: color(0xf5f5f7ff),
                field: color(0xffffffff),
                text: color(0x242426ff),
                dim: color(0x737378ff),
                line: color(0x0000001f),
                hover: color(0x00000010),
                accent: color(0x0a63e0ff),
                on_accent: color(0xffffffff),
                glyph: color(0x0a63e0ff),
                idle: color(0xd6d6d9ff),
                trail: color(0x0a63e026),
                danger: color(0xc9291dff),
                caution: color(0x9a6100ff),
                scrim: color(0x00000033),
                leave: color(0xc42b1cff),
            }
        }
    }
}

/// Gives gpui-component's inputs and menus the same look. Run after each light/dark change.
pub fn apply(cx: &mut App) {
    let tone = Tone::of(cx);
    let theme = Theme::global_mut(cx);
    theme.font_size = px(13.);
    theme.radius = px(6.);
    // Its root view paints this over the whole window and would hide the blur.
    theme.colors.background = gpui::transparent_black();
    theme.colors.foreground = tone.text;
    theme.colors.muted_foreground = tone.dim;
    theme.colors.border = tone.line;
    theme.colors.input = tone.line;
    theme.colors.ring = tone.accent;
    theme.colors.caret = tone.accent;
    theme.colors.popover = tone.sheet;
    theme.colors.popover_foreground = tone.text;
    theme.colors.accent = tone.accent;
    theme.colors.accent_foreground = tone.on_accent;
    theme.colors.selection = tone.accent.opacity(0.35);
}
