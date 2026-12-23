//! What the parity check's pretend server answers: `app/parity/listing.json`, recorded from the real `ListingUsecase`.
//! A program link called `<case>.stage` finds beside itself `<case>.json` with the desk and the jobs of a scenario.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize)]
struct Start {
    desk: Value,
    job: Vec<Value>,
}

#[derive(Default)]
pub struct World {
    /// Where the desk is kept, so that a window opened again finds it.
    file: PathBuf,
    pub desk: Value,
    pub job: Vec<Value>,
    recorded: Value,
}

fn list(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

impl World {
    pub fn read(program: &Path) -> Self {
        let read = |path: &Path| std::fs::read_to_string(path).expect("a file of the parity check");
        let file = program.with_extension("json");
        let Start { desk, job } = serde_json::from_str(&read(&file)).expect("the start");
        let listing = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/listing.json");
        Self {
            file,
            desk,
            job,
            recorded: serde_json::from_str(&read(&listing)).expect("the recorded world"),
        }
    }
    pub fn save(&self) {
        let start = json!({"desk":self.desk,"job":self.job});
        let _ = std::fs::write(&self.file, start.to_string());
    }

    pub fn remote(&self) -> Vec<Value> {
        list(&self.recorded["remote"])
            .map(|one| one["remote"].clone())
            .collect()
    }
    pub fn bucket(&self, remote: &Value) -> Vec<Value> {
        list(&self.recorded["remote"])
            .filter(|one| one["remote"]["id"] == *remote)
            .flat_map(|one| list(&one["bucket"]))
            .map(|name| json!({"name":name,"created":null}))
            .collect()
    }
    /// Every row of every folder at its last stage, with its bucket.
    pub fn row(&self) -> impl Iterator<Item = (&Value, &Value)> {
        list(&self.recorded["listing"]).flat_map(|one| {
            let bucket = &one["target"]["location"]["bucket"];
            let last = one["stage"].as_array().and_then(|stage| stage.last());
            last.into_iter()
                .flat_map(|stage| list(&stage["row"]))
                .map(move |row| (bucket, row))
        })
    }
    /// What a listing shows over time. Nothing for a folder nobody recorded.
    pub fn stage(&self, target: &Value) -> Vec<Value> {
        list(&self.recorded["listing"])
            .find(|one| one["target"] == *target)
            .map(|one| list(&one["stage"]).cloned().collect())
            .unwrap_or_default()
    }
    pub fn object(&self, key: &Value) -> Option<&Value> {
        list(&self.recorded["object"]).find(|one| one["key"] == *key)
    }
    pub fn report(&self, label: &Value) -> Vec<String> {
        list(&self.recorded["report"])
            .filter(|one| one["job"] == *label)
            .flat_map(|one| list(&one["item"]))
            .filter_map(|name| name.as_str().map(str::to_owned))
            .collect()
    }
}

/// The recorded rows of a stage in an arrangement, and its groups. A filter only leaves some out.
pub fn arrange(stage: &Value, arrangement: &Value) -> (Vec<usize>, Vec<(String, usize)>) {
    let filter = arrangement["filter"].as_str().unwrap_or_default();
    let filter = filter.to_lowercase();
    let keep = |at: &usize| {
        let name = stage["row"][*at]["name"].as_str().unwrap_or_default();
        name.to_lowercase().contains(&filter)
    };
    let same = |one: &&Value| {
        ["field", "order", "group"]
            .iter()
            .all(|part| one[part] == arrangement[part])
    };
    let Some(found) = list(&stage["arrangement"]).find(same) else {
        let count = list(&stage["row"]).count();
        return ((0..count).filter(keep).collect(), Vec::new());
    };
    let order: Vec<usize> = list(&found["offset"])
        .filter_map(|at| Some(at.as_u64()? as usize))
        .collect();
    let mut rest = order.as_slice();
    let mut span = Vec::new();
    for group in list(&found["span"]) {
        let count = group["count"].as_u64().unwrap_or(0) as usize;
        let (own, more) = rest.split_at(count.min(rest.len()));
        rest = more;
        let count = own.iter().filter(|at| keep(at)).count();
        if count > 0 {
            span.push((
                group["label"].as_str().unwrap_or_default().to_owned(),
                count,
            ));
        }
    }
    (order.into_iter().filter(keep).collect(), span)
}
