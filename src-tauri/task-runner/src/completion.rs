//! Terminal records contain no command, output, or reusable launch credentials.
use super::*;
const FILE: &str = "heavy-completions-v1.json";
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Completion {
    pub outcome: String,
    pub code: i32,
    pub successor: Option<String>,
    pub at_ms: u64,
}

fn load(q: &Queue) -> Result<BTreeMap<String, Completion>, String> {
    let path = q.dir.join(FILE);
    reject_link(&path)?;
    let f = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Default::default()),
        Err(e) => return Err(io_err(e)),
    };
    let mut records: BTreeMap<String, Completion> =
        serde_json::from_reader(f.take(256 * 1024)).map_err(|e| e.to_string())?;
    let time = now();
    records.retain(|_, r| time.abs_diff(r.at_ms) < 900_000);
    Ok(records)
}
pub fn completion(id: &str) -> Option<Completion> {
    let q = Queue::locate().ok()?;
    load(&q).ok()?.remove(id)
}
/// Call under the ledger writer lock. The old ID is a one-use stop key.
pub(super) fn record(
    q: &Queue,
    id: &str,
    name: &str,
    code: i32,
    successor: Option<String>,
) -> Result<(), String> {
    if q.legacy.is_some() {
        return Ok(());
    }
    let mut records = load(q)?;
    if successor.is_some()
        && !records
            .get(id)
            .is_some_and(|r| r.outcome == "restart-interrupted" && r.successor.is_none())
    {
        return Err("Missing or consumed restart reservation".into());
    }
    while records.len() >= 256 {
        let first = records
            .iter()
            .min_by_key(|(_, r)| r.at_ms)
            .unwrap()
            .0
            .clone();
        records.remove(&first);
    }
    records.insert(
        id.into(),
        Completion {
            outcome: name.into(),
            code,
            successor,
            at_ms: now(),
        },
    );
    publish(
        &q.dir,
        FILE,
        &serde_json::to_vec(&records).map_err(|e| e.to_string())?,
    )
}
