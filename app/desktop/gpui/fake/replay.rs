//! Plays one golden case: checks every line the client sends, and answers with the recorded lines.
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{BufRead, Write, stdin, stdout},
    path::Path,
};

fn read(path: &Path) -> Vec<Value> {
    std::fs::read_to_string(path)
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()))
        .lines()
        .map(|line| serde_json::from_str(line).expect("a recorded frame"))
        .collect()
}
fn id(frame: &mut Value) -> &mut Value {
    let field = if frame["_tag"] == "Request" {
        "id"
    } else {
        "requestId"
    };
    &mut frame[field]
}

pub fn run(case: &str) {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("../frame");
    let mut expected = read(&folder.join(format!("{case}.in.ndjson"))).into_iter();
    let mut answer = read(&folder.join(format!("{case}.out.ndjson")))
        .into_iter()
        .peekable();
    // Recorded ids and this client's ids differ. The first use of each pairs them.
    let mut known: HashMap<String, Value> = HashMap::new();
    let mut unread: Option<String> = None;
    for line in stdin().lock().lines().map_while(Result::ok) {
        let mut got: Value = serde_json::from_str(&line).expect("a frame");
        // A client may interrupt or acknowledge after the recording ends.
        let Some(mut want) = expected.next() else {
            continue;
        };
        let name = id(&mut want).to_string();
        if want["_tag"] == "Request" {
            known.insert(name.clone(), id(&mut got).clone());
        }
        *id(&mut want) = known.get(&name).cloned().unwrap_or(Value::Null);
        if got != want {
            // Not a frame, so the client reports it as the reason the helper ended.
            println!("expected {want} but got {got}");
            return;
        }
        if want["_tag"] == "Ack" {
            unread = None;
        }
        while let Some(next) = answer.peek_mut() {
            let name = id(next).to_string();
            let Some(own) = known.get(&name).filter(|_| unread.as_ref() != Some(&name)) else {
                break;
            };
            *id(next) = own.clone();
            if next["_tag"] == "Chunk" {
                unread = Some(name);
            }
            let mut out = stdout().lock();
            let _ = writeln!(out, "{next}").and_then(|()| out.flush());
            answer.next();
        }
    }
}
