//! A scripted helper: exact control over order, chunks, failure and death, and behind
//! that a pretend Finder service. Run the app with `FIND3R_SERVICE` set to this binary
//! to use the window without any storage.
mod demo;
mod replay;
mod shelf;
mod world;
use demo::{Answer, Demo, Flow};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, Write, stdin, stdout},
    path::Path,
    sync::mpsc::{self, RecvTimeoutError},
    time::{Duration, Instant},
};

struct Open {
    flow: Flow,
    seen: u64,
    /// The last chunk was acknowledged.
    ready: bool,
}

struct Helper {
    demo: Demo,
    open: HashMap<String, Open>,
    held: Vec<(String, Value)>,
    count: HashMap<String, (u64, u64)>,
    sent: u64,
    /// Loading and jobs stand still.
    frozen: bool,
    interrupted: u64,
    /// Frames read, apart from the question about them.
    heard: u64,
    /// Calls whose replies are kept until `Flush`, as a slow helper would.
    stall: Vec<String>,
    late: Vec<(String, String, Answer)>,
    /// Answers cross with the interrupt of their call.
    cross: bool,
    wait_for_flush: bool,
}

fn write(frame: Value) {
    let mut out = stdout().lock();
    if writeln!(out, "{frame}").and_then(|()| out.flush()).is_err() {
        std::process::exit(0);
    }
}
fn succeed(id: &str, value: Value) {
    write(json!({"_tag":"Exit","requestId":id,"exit":{"_tag":"Success","value":value}}));
}
fn fail(id: &str, reason: Value) {
    write(json!({"_tag":"Exit","requestId":id,"exit":{"_tag":"Failure","cause":[reason]}}));
}

impl Helper {
    /// One chunk, then nothing until it is acknowledged.
    fn advance(&mut self, id: &str) {
        let Some((next, upto)) = self.count.get_mut(id) else {
            return;
        };
        if next < upto {
            *next += 1;
            self.sent += 1;
            write(json!({"_tag":"Chunk","requestId":id,"values":[*next]}));
        } else {
            self.count.remove(id);
            succeed(id, Value::Null);
        }
    }

    fn request(&mut self, id: &str, tag: &str, payload: Value) {
        match tag {
            "Echo" => succeed(id, payload),
            "Hold" => self.held.push((id.into(), payload)),
            "Release" => {
                succeed(id, Value::Null);
                for (id, payload) in self.held.drain(..) {
                    succeed(&id, payload);
                }
            }
            "Count" => {
                self.count
                    .insert(id.into(), (0, payload["upto"].as_u64().unwrap_or(1)));
                self.advance(id);
            }
            "Sent" => succeed(id, json!(self.sent)),
            "Freeze" => {
                self.frozen = payload == true;
                succeed(id, Value::Null)
            }
            "Watched" => {
                let watch = self.open.values();
                let count = watch.filter(|open| matches!(open.flow, Flow::Watch(_)));
                succeed(id, json!(count.count()))
            }
            "Heard" => {
                self.heard -= 1;
                succeed(id, json!(self.heard))
            }
            "Interrupted" => succeed(id, json!(self.interrupted)),
            "Fail" => fail(id, json!({"_tag":"Fail","error":payload})),
            "ProtocolError" => write(json!({
                "_tag":"ClientProtocolError", "error":"rejected", "requestIds":[id]
            })),
            "UnscopedDefect" => {
                succeed(id, Value::Null);
                write(json!({"_tag":"Defect","defect":"bad frame"}));
            }
            "Die" => fail(id, json!({"_tag":"Die","defect":"boom"})),
            "Garble" => println!("Listening"),
            "Crash" => std::process::exit(3),
            "Cross" => {
                self.cross = payload == true;
                succeed(id, Value::Null);
            }
            "WaitForFlush" => {
                self.wait_for_flush = payload == true;
                succeed(id, Value::Null);
            }
            // How many calls with this name wait for an answer.
            "Late" => {
                let late = self.late.iter().filter(|(_, held, _)| payload == *held);
                succeed(id, json!(late.count()));
            }
            "Stall" => {
                self.stall.push(payload.as_str().unwrap_or_default().into());
                succeed(id, Value::Null);
            }
            // The answer to the last request comes first.
            "Swap" => {
                self.late.reverse();
                succeed(id, Value::Null);
            }
            "Flush" => {
                self.stall.clear();
                for (id, _, answer) in std::mem::take(&mut self.late) {
                    self.answer(&id, answer);
                }
                succeed(id, Value::Null);
            }
            _ => match self.demo.call(tag, payload) {
                // Worked out now, told later.
                Some(answer) if self.stall.iter().any(|held| held == tag) => {
                    self.late.push((id.into(), tag.into(), answer))
                }
                Some(answer) => self.answer(id, answer),
                None => fail(
                    id,
                    json!({"_tag":"Die","defect":format!("Unknown request {tag}")}),
                ),
            },
        }
    }
    fn answer(&mut self, id: &str, answer: Answer) {
        match answer {
            Answer::Now(value) => succeed(id, value),
            Answer::Fail(error) => fail(id, json!({"_tag":"Fail","error":error})),
            Answer::Stream(flow) => {
                let open = Open {
                    flow,
                    seen: 0,
                    ready: true,
                };
                self.open.insert(id.into(), open);
            }
        }
    }

    /// Sends one chunk on each stream that has news and was acknowledged.
    fn flow(&mut self) {
        let quiet = self.stall.iter().any(|held| held == "ListingWatch");
        self.open.retain(|id, open| {
            if !open.ready || (quiet && matches!(open.flow, Flow::Watch(_))) {
                return true;
            }
            match self.demo.advance(&mut open.flow, &mut open.seen) {
                None => true,
                Some(Ok(value)) => {
                    open.ready = false;
                    write(json!({"_tag":"Chunk","requestId":id,"values":[value]}));
                    true
                }
                Some(Err(true)) => {
                    succeed(id, Value::Null);
                    false
                }
                Some(Err(false)) => {
                    fail(
                        id,
                        json!({"_tag":"Fail","error":{"_tag":"ListingExpired","listingId":""}}),
                    );
                    false
                }
            }
        });
    }
    fn tick(&mut self) {
        if self.frozen {
            return;
        }
        let watched: Vec<_> = self
            .open
            .values()
            .filter_map(|open| match &open.flow {
                Flow::Watch(id) => Some(id.clone()),
                _ => None,
            })
            .collect();
        self.demo.tick(&watched);
    }

    fn receive(&mut self, frame: Value) {
        self.heard += 1;
        let id = frame["requestId"].as_str().unwrap_or_default().to_owned();
        match frame["_tag"].as_str() {
            Some("Request") => {
                let id = frame["id"].as_str().unwrap_or_default().to_owned();
                let tag = frame["tag"].as_str().unwrap_or_default().to_owned();
                self.request(&id, &tag, frame["payload"].clone());
            }
            Some("Ack") => {
                if let Some(open) = self.open.get_mut(&id) {
                    open.ready = true;
                }
                self.advance(&id)
            }
            Some("Interrupt") => {
                self.interrupted += 1;
                self.count.remove(&id);
                self.open.remove(&id);
                self.held.retain(|(held, _)| *held != id);
                if let Some(at) = self.late.iter().position(|(late, ..)| *late == id) {
                    if self.wait_for_flush {
                        return;
                    }
                    let (_, _, answer) = self.late.remove(at);
                    if self.cross {
                        return self.answer(&id, answer);
                    }
                    // It was stopped before it had done anything.
                    if let Answer::Now(value) = answer
                        && value.get("manifestId").is_some()
                    {
                        self.demo.call("SelectionRelease", value);
                    }
                }
                fail(&id, json!({"_tag":"Interrupt","fiberId":null}));
            }
            _ => {}
        }
    }
}

/// Opens as a document of a thousand pages or as a video, and then does not draw them.
fn view(how: &str) {
    for line in stdin().lines().map_while(Result::ok) {
        if line.contains("Paper") && how != "mute" {
            let page = vec![[300, 400]; 500];
            write(json!({"Paper":{"page":page,"count":1_000}}));
            continue;
        }
        if line.contains("Film") && how != "mute" {
            write(json!({"Film":{"length":3,"pictured":true}}));
            continue;
        }
        match how {
            // More than it was asked for, and without the pixels.
            "lie" => write(json!({"Picture":{"width":60_000,"height":60_000}})),
            "crash" => std::process::exit(1),
            _ => std::thread::sleep(Duration::from_secs(3_600)),
        }
    }
}

fn main() {
    // A test names this binary `<case>.replay`.
    let own = std::env::args().next().unwrap_or_default();
    let name = Path::new(&own).file_name().and_then(|name| name.to_str());
    let name = name.unwrap_or_default();
    if let Some(case) = name.strip_suffix(".replay") {
        return replay::run(case);
    }
    // One that cannot start, `<code>.exit`.
    if let Some(code) = name.strip_suffix(".exit") {
        std::process::exit(code.parse().unwrap_or(1));
    }
    // A viewer that fails, `<how>.viewer`.
    if let Some(how) = name.strip_suffix(".viewer") {
        return view(how);
    }
    // The parity check names it `<case>.stage`, and the picture for the README `<any>.healthy`.
    let demo = if name.ends_with(".stage") {
        Demo::of(world::World::read(Path::new(&own)))
    } else if name.ends_with(".healthy") {
        Demo::healthy()
    } else {
        Demo::new()
    };
    let (tx, rx) = mpsc::channel::<Value>();
    std::thread::spawn(move || {
        for line in stdin().lock().lines() {
            let Some(frame) = line.ok().and_then(|line| serde_json::from_str(&line).ok()) else {
                break;
            };
            if tx.send(frame).is_err() {
                break;
            }
        }
    });
    let mut helper = Helper {
        demo,
        open: HashMap::new(),
        held: Vec::new(),
        count: HashMap::new(),
        sent: 0,
        frozen: false,
        interrupted: 0,
        heard: 0,
        stall: Vec::new(),
        late: Vec::new(),
        cross: false,
        wait_for_flush: false,
    };
    // Things happen by themselves only when nothing was asked for a while. An echo is how a test waits for that.
    let quiet = Duration::from_millis(60);
    let mut next = Instant::now() + quiet;
    loop {
        match rx.recv_timeout(next.saturating_duration_since(Instant::now())) {
            Ok(frame) => {
                if frame["tag"] != "Echo" && frame["_tag"] != "Ack" {
                    next = Instant::now() + quiet;
                }
                helper.receive(frame)
            }
            Err(RecvTimeoutError::Timeout) => {
                helper.tick();
                next = Instant::now() + quiet;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
        helper.flow();
    }
}
