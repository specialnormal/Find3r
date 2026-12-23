//! Effect RPC frames as newline-delimited JSON. Knows nothing about Find3r calls.
use serde::Deserialize;
use serde_json::{Value, json};

/// Why a request did not succeed.
#[derive(Clone, Debug, PartialEq)]
pub enum Failure {
    /// A tagged error declared by the contract.
    Typed(Value),
    /// The helper hit a bug. The text is for a log, not for a person.
    Defect(String),
    Interrupted,
    /// The helper is gone, so the outcome is unknown.
    Dead,
    /// The helper answered with a payload this build cannot read.
    Mismatch(String),
}

impl Failure {
    pub fn tag(&self) -> &str {
        match self {
            Self::Typed(error) => error["_tag"].as_str().unwrap_or("Unknown"),
            Self::Defect(_) => "Defect",
            Self::Interrupted => "Interrupted",
            Self::Dead => "Dead",
            Self::Mismatch(_) => "Mismatch",
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Reply {
    Chunk(String, Vec<Value>),
    Exit(String, Result<Value, Failure>),
    /// `None` means every open request failed.
    Broken(Option<Vec<String>>, Failure),
    Ignored,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Id {
    Text(String),
    Number(u64),
}
impl From<Id> for String {
    fn from(id: Id) -> Self {
        match id {
            Id::Text(text) => text,
            Id::Number(number) => number.to_string(),
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "_tag")]
enum Exit {
    Success {
        #[serde(default)]
        value: Value,
    },
    Failure {
        cause: Vec<Reason>,
    },
}

#[derive(Deserialize)]
#[serde(tag = "_tag")]
enum Reason {
    Fail {
        error: Value,
    },
    Die {
        #[serde(default)]
        defect: Value,
    },
    Interrupt,
}

#[derive(Deserialize)]
#[serde(tag = "_tag", rename_all_fields = "camelCase")]
enum Frame {
    Chunk {
        request_id: Id,
        values: Vec<Value>,
    },
    Exit {
        request_id: Id,
        exit: Exit,
    },
    Defect {
        #[serde(default)]
        defect: Value,
    },
    ClientProtocolError {
        error: Value,
        request_ids: Option<Vec<Id>>,
    },
    #[serde(other)]
    Other,
}

/// The typed failure wins over a defect, and a defect over an interruption.
fn failure(cause: Vec<Reason>) -> Failure {
    let mut found = Failure::Interrupted;
    for reason in cause {
        match reason {
            Reason::Fail { error } => return Failure::Typed(error),
            Reason::Die { defect } => found = Failure::Defect(defect.to_string()),
            Reason::Interrupt => {}
        }
    }
    found
}

pub fn decode(line: &str) -> Result<Reply, serde_json::Error> {
    Ok(match serde_json::from_str(line)? {
        Frame::Chunk { request_id, values } => Reply::Chunk(request_id.into(), values),
        Frame::Exit { request_id, exit } => Reply::Exit(
            request_id.into(),
            match exit {
                Exit::Success { value } => Ok(value),
                Exit::Failure { cause } => Err(failure(cause)),
            },
        ),
        Frame::Defect { defect } => Reply::Broken(None, Failure::Defect(defect.to_string())),
        Frame::ClientProtocolError { error, request_ids } => Reply::Broken(
            request_ids.map(|ids| ids.into_iter().map(String::from).collect()),
            Failure::Defect(error.to_string()),
        ),
        Frame::Other => Reply::Ignored,
    })
}

pub fn request(id: &str, tag: &str, payload: Value) -> String {
    json!({"_tag":"Request","id":id,"tag":tag,"payload":payload,"headers":[]}).to_string()
}
pub fn ack(id: &str) -> String {
    json!({"_tag":"Ack","requestId":id}).to_string()
}
pub fn interrupt(id: &str) -> String {
    json!({"_tag":"Interrupt","requestId":id}).to_string()
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn reads_the_frames_recorded_from_effect() {
        assert_eq!(
            decode(r#"{"_tag":"Chunk","requestId":"1","values":[7]}"#).unwrap(),
            Reply::Chunk("1".into(), vec![json!(7)])
        );
        assert_eq!(
            decode(r#"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":null}}"#)
                .unwrap(),
            Reply::Exit("1".into(), Ok(Value::Null))
        );
        let failed = decode(
            r#"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"E"}}]}}"#,
        );
        assert_eq!(
            failed.unwrap(),
            Reply::Exit("1".into(), Err(Failure::Typed(json!({"_tag":"E"}))))
        );
    }

    #[test]
    fn a_void_success_may_omit_its_value() {
        let line = r#"{"_tag":"Exit","requestId":4,"exit":{"_tag":"Success"}}"#;
        assert_eq!(
            decode(line).unwrap(),
            Reply::Exit("4".into(), Ok(Value::Null))
        );
    }

    #[test]
    fn a_typed_error_is_reported_ahead_of_a_defect_or_interruption() {
        let line = r#"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Interrupt","fiberId":3},{"_tag":"Die","defect":"x"},{"_tag":"Fail","error":{"_tag":"Denied"}}]}}"#;
        let Reply::Exit(_, Err(error)) = decode(line).unwrap() else {
            panic!("expected a failure")
        };
        assert_eq!(error.tag(), "Denied");
    }

    #[test]
    fn a_defect_breaks_every_request_and_a_protocol_error_only_those_it_names() {
        assert!(matches!(
            decode(r#"{"_tag":"Defect","defect":"boom"}"#).unwrap(),
            Reply::Broken(None, Failure::Defect(_))
        ));
        assert!(matches!(
            decode(r#"{"_tag":"ClientProtocolError","error":{},"requestIds":["3",4]}"#).unwrap(),
            Reply::Broken(Some(ids), _) if ids == ["3", "4"]
        ));
    }

    #[test]
    fn unknown_frames_are_ignored_and_garbage_is_refused() {
        assert_eq!(decode(r#"{"_tag":"Pong"}"#).unwrap(), Reply::Ignored);
        assert!(decode("Listening on 8080").is_err());
    }

    #[test]
    fn writes_the_frames_effect_accepts() {
        assert_eq!(
            serde_json::from_str::<Value>(&request("1", "Echo", json!({}))).unwrap(),
            json!({"_tag":"Request","id":"1","tag":"Echo","payload":{},"headers":[]})
        );
        assert_eq!(ack("1"), r#"{"_tag":"Ack","requestId":"1"}"#);
        assert_eq!(interrupt("1"), r#"{"_tag":"Interrupt","requestId":"1"}"#);
    }
}
