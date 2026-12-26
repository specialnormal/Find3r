//! The pages of a document in Quick Look. Only those near the view are drawn and held.
use super::{
    look,
    tone::Tone,
    widget::{self, col, row},
};
use crate::{
    host::Host,
    picture,
    state::paper::{self, Paper},
    viewer::{Ask, EDGE, Lost, Refusal, Tell, Viewer},
};
use gpui::{prelude::*, *};
use gpui_component::scroll::Scrollbar;
use std::{collections::HashMap, ops::Range, path::Path, sync::Arc};

/// The lines at both sides of the sheet.
const EDGE_LINE: f32 = 2.;

pub fn reason(refusal: Refusal) -> &'static str {
    match refusal {
        Refusal::Locked => "This PDF needs a password.",
        Refusal::Unreadable => "This PDF cannot be shown here.",
    }
}

pub fn large(size: u64) -> String {
    let size = widget::size(size);
    format!("At {size}, this PDF is too large to show here.")
}

struct Page {
    /// Pixels asked for. Another width of the sheet or another screen needs another picture.
    width: u32,
    /// None for a page that could not be drawn.
    image: Option<Arc<RenderImage>>,
}

pub struct Reader {
    host: Host,
    viewer: Viewer,
    paper: Paper,
    /// Pages of the whole document. Not all may be offered.
    count: usize,
    page: HashMap<usize, Page>,
    want: Range<usize>,
    width: u32,
    /// The width of a page on the screen, as it was drawn last.
    room: f32,
    task: Option<Task<()>>,
    lost: bool,
    pub scroll: ScrollHandle,
}

impl Reader {
    /// Opens a document. Fails with what to tell the user.
    pub async fn open(
        program: &Path,
        path: &Path,
        host: Host,
        cx: &mut AsyncApp,
    ) -> Result<Entity<Self>, String> {
        let unreadable = || reason(Refusal::Unreadable).to_owned();
        let viewer = Viewer::start(program, path).map_err(|_| unreadable())?;
        let clock = cx.background_executor().clone();
        let (page, count) = match viewer.ask(Ask::Paper, &clock).await {
            Ok((Tell::Paper { page, count }, _)) => (page, count),
            Ok((Tell::Refused(refusal), _)) => return Err(reason(refusal).into()),
            Ok(_) | Err(Lost) => return Err(unreadable()),
        };
        cx.new(|cx| {
            // Its pictures leave the graphics card with it.
            cx.on_release(|this: &mut Self, cx| this.keep(0..0, cx))
                .detach();
            Self {
                host,
                viewer,
                paper: Paper::new(&page),
                count,
                page: HashMap::new(),
                want: 0..0,
                width: 0,
                room: 0.,
                task: None,
                lost: false,
                scroll: ScrollHandle::new(),
            }
        })
        .map_err(|_| unreadable())
    }
    /// How many of its pages have a picture now.
    pub fn held(&self) -> usize {
        self.page
            .values()
            .filter(|page| page.image.is_some())
            .count()
    }

    /// Its process is gone, so pages without a picture stay without one.
    pub fn lost(&self) -> bool {
        self.lost
    }

    fn keep(&mut self, want: Range<usize>, cx: &mut App) {
        let old = self.page.extract_if(|at, _| !want.contains(at));
        for image in old.filter_map(|(_, page)| page.image) {
            picture::release(image, cx);
        }
    }
    /// Asks for one missing picture at a time, from the top. What is no longer near by then is not asked for.
    fn fill(&mut self, cx: &mut Context<Self>) {
        if self.task.is_some() || self.lost {
            return;
        }
        let width = self.width;
        let current = |at: &usize| self.page.get(at).is_some_and(|page| page.width == width);
        let Some(at) = self.want.clone().find(|at| !current(at)) else {
            return;
        };
        let clock = cx.background_executor().clone();
        let answer = self.viewer.ask(Ask::Page { at, width }, &clock);
        self.task = Some(cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.task = None;
                match answer {
                    Ok((tell, byte)) => {
                        let image = match tell {
                            Tell::Picture { width, height } => picture::raw(width, height, byte),
                            Tell::Paper { .. } | Tell::Refused(_) => None,
                        };
                        let image = image.map(Arc::new);
                        let old = this.page.insert(at, Page { width, image });
                        if let Some(image) = old.and_then(|page| page.image) {
                            picture::release(image, cx);
                        }
                        this.keep(this.want.clone(), cx);
                    }
                    Err(Lost) => this.lost = true,
                }
                this.fill(cx);
                cx.notify();
            });
        }));
    }
    /// Moves by almost a sheet.
    pub fn turn(&mut self, down: bool, cx: &mut Context<Self>) {
        let (view, most) = (self.scroll.bounds().size.height, self.scroll.max_offset());
        let mut offset = self.scroll.offset();
        let height = f32::from(view + most.height);
        offset.y = -px(paper::turn(-f32::from(offset.y), view.into(), height, down));
        self.scroll.set_offset(offset);
        cx.notify();
    }
}

impl Render for Reader {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tone = Tone::of(cx);
        let sheet = look::sheet(self.host, window);
        let width = f32::from(sheet.width) - EDGE_LINE - 2. * paper::GAP;
        let view = f32::from(sheet.height);
        let mut top = -f32::from(self.scroll.offset().y);
        if self.room > 0. && self.room != width {
            top = self.paper.carry(self.room, width, top);
            self.scroll.set_offset(point(px(0.), px(-top)));
        }
        self.room = width;
        // As GPUI will do once it has measured the pages.
        top = top.clamp(0., (self.paper.height(width) - view).max(0.));
        self.want = self.paper.near(width, top, view);
        self.width = ((width * window.scale_factor()).round() as u32).min(EDGE);
        self.keep(self.want.clone(), cx);
        self.fill(cx);

        let page = self.paper.place(width).enumerate();
        let near = page.skip(self.want.start).take(self.want.len());
        let near: Vec<_> = near
            .map(|(at, (top, height))| {
                let page = self.page.get(&at);
                let failed = self.lost || page.is_some_and(|page| page.image.is_none());
                let image = page.and_then(|page| page.image.clone());
                row()
                    .absolute()
                    .left(px(paper::GAP))
                    .top(px(top))
                    .w(px(width))
                    .h(px(height))
                    .justify_center()
                    // Paper is white in the dark as well.
                    .bg(white())
                    .shadow_sm()
                    .map(|d| match image {
                        Some(image) => {
                            d.child(img(image).size_full().object_fit(ObjectFit::Contain))
                        }
                        None if failed => d
                            .text_color(tone.dim)
                            .child("This page cannot be shown here."),
                        None => d,
                    })
            })
            .collect();
        let offered = self.paper.count();
        col()
            .debug_selector(|| "look-pdf".into())
            .size_full()
            // The sheet clips to a rectangle, so its corners are ours to round.
            .rounded_b(px(11.))
            .bg(tone.bar)
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .child(
                        div()
                            .id("paper")
                            .size_full()
                            .overflow_y_scroll()
                            .track_scroll(&self.scroll)
                            .child(
                                div()
                                    .relative()
                                    .w_full()
                                    .h(px(self.paper.height(width)))
                                    .children(near),
                            ),
                    )
                    .child(
                        div()
                            .absolute()
                            .inset_0()
                            .child(Scrollbar::vertical(&self.scroll)),
                    ),
            )
            .when(offered < self.count, |d| {
                d.child(
                    div()
                        .px(px(16.))
                        .py(px(6.))
                        .bg(tone.content)
                        .text_color(tone.dim)
                        .child(format!(
                            "Only the first {offered} of {} pages are shown.",
                            self.count
                        )),
                )
            })
    }
}
