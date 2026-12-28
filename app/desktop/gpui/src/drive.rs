//! Plays a script in the real window. Only the `drive` feature compiles it, and no released app has that feature.
//! `deploy/drive.sh` uses it, because sending keys from outside needs a permission only the user can grant.
use crate::{
    action,
    contract::{Job, JobState, Listing, ListingPhase},
    finder::Finder,
    native::{self, Held, Pointer},
    pane::Pane,
    state::{job, place::Place, preset},
    update::Phase,
    view::{
        form::{Outcome, Way},
        sheet::Sheet,
        tone,
    },
};
use gpui::{prelude::*, *};
use gpui_component::{Root, Theme, ThemeMode};
use std::{
    path::Path,
    time::{Duration, Instant},
};

const SCRIPT: &str = "FIND3R_DRIVE";
const TICK: Duration = Duration::from_millis(15);
const LIMIT: Duration = Duration::from_secs(30);

/// Runs the script named in the environment, then quits. Each line is a command and its arguments, split by tabs.
pub fn start(window: WindowHandle<Root>, cx: &mut App) {
    let Some(path) = std::env::var_os(SCRIPT) else {
        return;
    };
    // The installer listens to what this window prints, and the script has been played before the update.
    if crate::update::awaiting_frame() || crate::update::recovered() {
        return;
    }
    cx.spawn(async move |cx| {
        let result = match std::fs::read_to_string(&path) {
            Ok(script) => play(&script, window, cx).await,
            Err(error) => Err(error.to_string()),
        };
        match result {
            Ok(()) => println!("drive: finished"),
            Err(why) => println!("drive: FAILED {why}"),
        }
        let _ = cx.update(|cx| cx.quit());
    })
    .detach();
}

struct Stage<'a> {
    window: WindowHandle<Root>,
    finder: Entity<Finder>,
    cx: &'a mut AsyncApp,
}

async fn play(
    script: &str,
    window: WindowHandle<Root>,
    cx: &mut AsyncApp,
) -> std::result::Result<(), String> {
    let finder = window
        .update(cx, |root, _, _| {
            root.view().clone().downcast::<Finder>().ok()
        })
        .ok()
        .flatten()
        .ok_or("the window shows something else")?;
    let mut stage = Stage { window, finder, cx };
    for line in script.lines().filter(|line| !line.is_empty()) {
        let word: Vec<&str> = line.split('\t').collect();
        // A script holds a secret, so only the command is logged.
        println!("drive: {}", word[0]);
        stage
            .step(&word)
            .await
            .map_err(|why| format!("at {}: {why}", word[0]))?;
    }
    Ok(())
}

impl Stage<'_> {
    fn act<T>(
        &mut self,
        act: impl FnOnce(&mut Finder, &mut Window, &mut Context<Finder>) -> T,
    ) -> std::result::Result<T, String> {
        let finder = self.finder.clone();
        self.window
            .update(self.cx, |_, window, cx| {
                finder.update(cx, |finder, cx| act(finder, window, cx))
            })
            .map_err(|error| error.to_string())
    }
    async fn until(&mut self, done: impl Fn(&Finder) -> bool) -> std::result::Result<(), String> {
        let end = Instant::now() + LIMIT;
        while !self.act(|finder, _, _| done(finder))? {
            if Instant::now() > end {
                let seen = self.act(|finder, _, _| {
                    format!(
                        "{:?} {:?} {:?}",
                        finder.status(),
                        finder.note,
                        finder.pane().fault
                    )
                })?;
                return Err(format!("nothing happened; the window says {seen}"));
            }
            self.cx.background_executor().timer(TICK).await;
        }
        Ok(())
    }
    /// Through the untyped handle, because keys may change the root view itself.
    fn send(&mut self, act: impl FnOnce(&mut Window, &mut App)) -> std::result::Result<(), String> {
        AnyWindowHandle::from(self.window)
            .update(self.cx, |_, window, cx| act(window, cx))
            .map_err(|error| error.to_string())
    }
    fn press(&mut self, key: Keystroke) -> std::result::Result<(), String> {
        self.send(|window, cx| {
            window.dispatch_keystroke(key, cx);
        })
    }
    /// The pointer goes through AppKit, as a person's does.
    async fn mouse(
        &mut self,
        kind: Pointer,
        x: &str,
        y: &str,
        held: Held,
    ) -> std::result::Result<(), String> {
        let read = |text: &str| text.parse::<f64>().map_err(|_| "a bad place");
        let (x, y) = (read(x)?, read(y)?);
        let height = self.act(|_, window, _| f64::from(window.viewport_size().height))?;
        native::point(kind, x, height - y, held);
        self.cx
            .background_executor()
            .timer(Duration::from_millis(60))
            .await;
        Ok(())
    }
    async fn shot(&mut self, path: &str) -> std::result::Result<(), String> {
        // Two frames, so that the picture shows the state just reached.
        self.cx
            .background_executor()
            .timer(Duration::from_millis(40))
            .await;
        native::capture(Path::new(path))
    }

    fn go(&mut self, remote: &str, bucket: &str, prefix: &str) -> std::result::Result<(), String> {
        self.act(|finder, _, cx| {
            let known = finder.remote.iter().find(|one| one.name() == remote);
            if let Some(id) = known.map(|one| one.id().to_owned()) {
                finder.go(Place::bucket(&id, bucket).folder(prefix), cx);
            }
        })
    }

    async fn step(&mut self, word: &[&str]) -> std::result::Result<(), String> {
        match word {
            ["ready"] => self.until(|finder| finder.status.is_some()).await,
            ["status"] => {
                let status = self.act(|finder, _, _| format!("{:?}", finder.status))?;
                println!("drive: {status}");
                Ok(())
            }
            ["remote", provider, name, endpoint, region, access, secret] => {
                self.send(|window, cx| window.dispatch_action(Box::new(action::NewRemote), cx))?;
                self.until(|finder| finder.form.is_some()).await?;
                self.act(|finder, window, cx| {
                    let Some(form) = &mut finder.form else {
                        return;
                    };
                    if let Some(at) = preset::all().iter().position(|one| one.label == *provider) {
                        form.choose(at, window, cx);
                    }
                    for (field, value) in [
                        (&form.name, name),
                        (&form.endpoint, endpoint),
                        (&form.region, region),
                        (&form.access, access),
                        (&form.secret, secret),
                    ] {
                        field.update(cx, |field, cx| field.set_value(value.to_string(), window, cx));
                    }
                })
            }
            // The provider is asked, and does not agree.
            ["refused"] => {
                self.act(|finder, window, cx| finder.submit(Way::Connect, window, cx))?;
                self.until(|finder| {
                    finder
                        .form
                        .as_ref()
                        .is_some_and(|form| matches!(form.outcome, Outcome::Refused { .. }))
                })
                .await
            }
            ["save", name] => {
                self.act(|finder, window, cx| finder.submit(Way::Connect, window, cx))?;
                self.until(|finder| {
                    finder.form.is_none() && finder.remote.iter().any(|remote| remote.name() == *name)
                })
                .await
            }
            // A folder too large to be read whole stops at its pause.
            ["open", remote, bucket] => {
                self.go(remote, bucket, "")?;
                self.until(|finder| {
                    let paused = |meta: &Listing| meta.phase == ListingPhase::Paused;
                    finder.pane().meta.as_ref().is_some_and(paused)
                })
                .await
            }
            ["go", remote, bucket, prefix, count] => {
                let count: usize = count.parse().map_err(|_| "a bad count")?;
                self.go(remote, bucket, prefix)?;
                self.until(|finder| {
                    finder.pane().listing.count() == count
                        && finder.pane().meta.as_ref().is_some_and(|meta| meta.complete)
                })
                .await
            }
            ["type", text] => {
                for letter in text.chars() {
                    self.press(Keystroke {
                        key: letter.to_string(),
                        key_char: Some(letter.to_string()),
                        ..Default::default()
                    })?;
                }
                Ok(())
            }
            ["chosen", name] => {
                self.until(|finder| finder.selection.only().is_some_and(|row| row.name() == *name))
                    .await
            }
            ["key", key] => self.press(Keystroke::parse(key).map_err(|error| error.to_string())?),
            ["asked"] => {
                self.until(|finder| matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.is_some()))
                    .await
            }
            // Agrees, then follows the newest job to its end and photographs it on the way.
            ["confirm", path] => {
                let known = self.act(|finder, _, _| finder.board.job().len())?;
                self.act(|finder, _, cx| finder.confirm(cx))?;
                self.follow(known, path).await
            }
            ["rows", count] => {
                let count: usize = count.parse().map_err(|_| "a bad count")?;
                self.until(|finder| {
                    finder.pane().listing.count() == count && finder.pane().meta.as_ref().is_some_and(|meta| meta.complete)
                })
                .await
            }
            ["wait", millis] => {
                let millis = millis.parse().map_err(|_| "a bad time")?;
                self.cx.background_executor().timer(Duration::from_millis(millis)).await;
                Ok(())
            }
            ["shot", path] => self.shot(path).await,
            ["size", wide, high] => {
                let read = |text: &str| text.parse::<f32>().map_err(|_| "a bad size");
                let size = size(px(read(wide)?), px(read(high)?));
                self.send(|window, _| window.resize(size))
            }
            ["look", look] => {
                let mode = if *look == "dark" { ThemeMode::Dark } else { ThemeMode::Light };
                self.send(|window, cx| {
                    Theme::change(mode, Some(window), cx);
                    tone::apply(cx);
                    window.refresh();
                })
            }
            // Every column has its rows, or a reason for having none.
            ["still"] => {
                self.until(|finder| {
                    let still = |pane: &Pane| {
                        let held = pane.listing.count() == 0 || pane.listing.row(0).is_some();
                        !pane.opening && held
                    };
                    finder.pane.iter().all(still)
                })
                .await
            }
            // A command by its name, as from the menu bar.
            ["do", name] => self.send(|window, cx| {
                if let Ok(action) = cx.build_action(&format!("find3r::{name}"), None) {
                    window.dispatch_action(action, cx);
                }
            }),
            ["press", x, y] => self.mouse(Pointer::Press, x, y, Held::Nothing).await,
            ["release", x, y] => self.mouse(Pointer::Release, x, y, Held::Nothing).await,
            ["menu", x, y] => {
                self.mouse(Pointer::Press, x, y, Held::Control).await?;
                self.mouse(Pointer::Release, x, y, Held::Control).await
            }
            ["move", x, y] => self.mouse(Pointer::Move, x, y, Held::Nothing).await,
            ["drag", x, y] => self.mouse(Pointer::Drag, x, y, Held::Nothing).await,
            ["drag", x, y, "option"] => self.mouse(Pointer::Drag, x, y, Held::Option).await,
            // The gallery has an answer for the selected file.
            ["large"] => {
                self.until(|finder| {
                    let large = finder.large.as_ref();
                    large.is_some_and(|large| !matches!(large.stage, crate::gallery::Stage::Waiting))
                })
                .await
            }
            // The sidebar asks whether to look for new versions.
            ["offered"] => self.until(|finder| finder.setting.offer(true).is_some()).await,
            ["choose", automatic] => {
                let automatic = *automatic == "true";
                self.act(|finder, _, cx| finder.choose_update(automatic, cx))?;
                self.until(|finder| finder.setting.update.as_ref().is_some_and(|update| update.automatic == Some(automatic)))
                    .await
            }
            ["setting"] => {
                self.press(Keystroke::parse("cmd-,").map_err(|error| error.to_string())?)?;
                self.until(|finder| matches!(finder.sheet, Some(Sheet::Setting)) && finder.setting.cache.is_some())
                    .await
            }
            // The real helper asks the real download page, so any answer will do. What it was is logged.
            ["check"] => {
                self.act(|finder, _, cx| finder.check_update(cx))?;
                self.until(|finder| !finder.setting.checking && finder.setting.update_text().is_some()).await?;
                let text = self.act(|finder, _, _| finder.setting.update_text())?;
                println!("drive: {text:?}");
                Ok(())
            }
            // Restarts into the update that was downloaded. The window ends if that works.
            ["update"] => {
                self.until(|finder| finder.desktop.state.as_ref().is_some_and(|state| state.phase == Phase::Ready))
                    .await?;
                self.act(|finder, _, cx| {
                    finder.show_update(cx);
                    finder.desktop.confirm = true;
                    finder.restart_update(cx);
                })?;
                if !self.act(|finder, _, _| finder.desktop.preparing)? {
                    return Err("the window is busy".into());
                }
                while self.act(|finder, _, _| finder.desktop.preparing)? {
                    self.cx.background_executor().timer(TICK).await;
                }
                let issue = self.act(|finder, _, _| finder.desktop.state.as_ref().and_then(|state| state.issue))?;
                Err(format!("the update did not begin: {issue:?}"))
            }
            ["clear"] => {
                self.act(|finder, _, cx| finder.clear_cache(cx))?;
                self.until(|finder| finder.setting.cleared).await
            }
            // The helper did not start.
            ["dead"] => {
                self.until(|finder| finder.dead).await?;
                let why = self.act(|finder, _, _| format!("{:?}", finder.why))?;
                println!("drive: {why}");
                Ok(())
            }
            // Opens the details of the newest job.
            ["detail"] => {
                self.act(|finder, _, cx| {
                    if let Some(id) = finder.board.job().first().map(|job| job.job_id.clone()) {
                        finder.toggle_report(&id, cx);
                    }
                })
            }
            // Only the scripted helper understands these.
            ["steer", tag, payload] => {
                let payload = serde_json::from_str(payload).map_err(|error| error.to_string())?;
                let call = self.act(|finder, _, _| finder.client.service().call(tag, payload))?;
                call.await.map(drop).map_err(|failure| format!("{failure:?}"))
            }
            _ => Err("unknown command or argument".into()),
        }
    }

    async fn follow(&mut self, known: usize, path: &str) -> std::result::Result<(), String> {
        let end = Instant::now() + LIMIT;
        let mut last = String::new();
        let (mut half, mut full) = (false, false);
        loop {
            let newest: Option<Job> = self.act(|finder, _, _| {
                finder
                    .board
                    .job()
                    .first()
                    .filter(|_| finder.board.job().len() > known)
                    .cloned()
            })?;
            if let Some(newest) = newest {
                let part = job::progress(&newest);
                let line = format!(
                    "{:?} {:?} {:.0}% {}/{}",
                    newest.state,
                    newest.phase,
                    part * 100.,
                    newest.done_count,
                    newest.count
                );
                if line != last {
                    println!("drive: job {line}");
                    last = line;
                }
                if job::ended(newest.state) {
                    self.shot(&format!("{path}-end.png")).await?;
                    return if newest.state == JobState::Succeeded {
                        Ok(())
                    } else {
                        Err(format!("the job ended: {:?}", newest.detail))
                    };
                }
                if !half && part > 0.2 && part < 1. {
                    half = true;
                    self.shot(&format!("{path}-half.png")).await?;
                } else if !full && part >= 1. {
                    full = true;
                    self.shot(&format!("{path}-full.png")).await?;
                }
            }
            if Instant::now() > end {
                return Err(format!("the job never ended: {last}"));
            }
            self.cx.background_executor().timer(TICK).await;
        }
    }
}
