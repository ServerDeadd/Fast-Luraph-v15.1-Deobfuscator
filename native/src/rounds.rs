use crate::capture::{Harness, Live, Trace, TraceInput, appended};
use crate::constant_dump::Merge;
use crate::lift::{Input, LARGE_DUMP, Stats};
use crate::process::{Deadline, Session};
use crate::trace;
use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::cmp::Reverse;
use std::collections::BTreeSet;
use std::env;
use std::fmt::Display;
use std::fs;
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::{Duration, Instant};

fn flag(name: &str) -> bool {
    env::var_os(name).is_some_and(|value| !value.is_empty())
}

fn setting<T: FromStr>(name: &str, default: T) -> Result<T>
where
    T::Err: Display,
{
    match env::var(name) {
        Ok(value) => value
            .parse()
            .map_err(|error| anyhow::anyhow!("{name}: {error}")),
        Err(env::VarError::NotPresent) => Ok(default),
        Err(error) => Err(error.into()),
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Reply {
    Fetch {
        paths: Vec<String>,
        patches: String,
    },
    Lift {
        stats: Stats,
        requests: BTreeSet<String>,
        patches: String,
        same_patches: bool,
    },
    Finished,
}

struct Runtime<'a> {
    harness: &'a Harness,
    input: &'a Input<'a>,
    once_file: PathBuf,
    live: Option<Live>,
    tried: bool,
}

fn trace_settings<'a>(
    input: &Input<'a>,
    path: &'a Path,
    config: &'a Map<String, Value>,
    timeout: Duration,
) -> TraceInput<'a> {
    TraceInput {
        source: input.patched,
        chunks: input.chunks,
        path,
        config,
        path2d: input.path2d,
        timeout,
        keep: false,
    }
}

impl<'a> Runtime<'a> {
    fn new(harness: &'a Harness, input: &'a Input<'a>) -> Self {
        Self {
            harness,
            input,
            once_file: appended(&input.trace_path, ".constant_round.harness.luau"),
            live: None,
            tried: false,
        }
    }

    fn live_fetch(&self) -> bool {
        !flag("DEOB_NO_FETCH") && !flag("DEOB_NO_SERVE")
    }

    fn timeout(&self) -> Duration {
        Duration::from_secs(self.input.args.timeout)
    }

    fn open(&mut self, deadline: &Deadline<'_>, synchronize: bool) {
        if self.tried || flag("DEOB_NO_SERVE") {
            return;
        }
        self.tried = true;
        let settings = trace_settings(self.input, &self.once_file, self.input.cfg, self.timeout());
        let result = Live::start(self.harness, settings, deadline).and_then(|(live, first)| {
            let served = trace::contract(&first.body);
            if flag("DEOB_SERVE_DIFF") {
                fs::write(
                    appended(&self.input.trace_path, ".serve_run.txt"),
                    self.input.run_text,
                )?;
                fs::write(
                    appended(&self.input.trace_path, ".serve_served.txt"),
                    &served,
                )?;
            }
            if !trace::same_contract(&served, self.input.run_text) {
                bail!("trace differs from the initial run");
            }
            if synchronize && let Err(error) = self.synchronize(first) {
                eprintln!("[!] kept the initial snapshot ({error:#})");
            }
            Ok(live)
        });
        match result {
            Ok(live) => self.live = Some(live),
            Err(error) => {
                eprintln!("[!] live harness unavailable ({error:#}); using offline constant rounds")
            }
        }
    }

    fn synchronize(&self, mut first: Trace) -> Result<()> {
        let snapshot = first
            .take_line("PROTOS")
            .filter(|data| !data.starts_with("error:"))
            .context("live session did not capture matching prototypes")?;
        let original = fs::read_to_string(&self.input.ppath)?;
        if !same_prototypes(&original, &snapshot)? {
            bail!("prototype identities differ from the initial capture");
        }
        // Table IDs belong to the Lua process that emitted the dump.
        let path = &self.input.ppath;
        let mut file = tempfile::NamedTempFile::new_in(
            path.parent().context("capture has no parent directory")?,
        )?;
        file.write_all(snapshot.as_bytes())?;
        file.persist(path)?;
        Ok(())
    }

    fn fetch(
        &mut self,
        paths: &[String],
        patches: &str,
        deadline: &Deadline<'_>,
    ) -> Result<String> {
        self.open(deadline, false);
        let timeout = self.timeout();
        let live = self.live.as_mut().context("live harness unavailable")?;
        let mut answer = live.request(&paths.join(";"), patches, "fetch", deadline, timeout)?;
        let value = answer
            .take_line("FETCH")
            .context("missing live constant result")?;
        if value.starts_with("error:") {
            bail!("{}", trim(&value, 300));
        }
        Ok(value)
    }

    fn force(
        &mut self,
        paths: &[String],
        patches: &str,
        deadline: &Deadline<'_>,
    ) -> Result<String> {
        self.open(deadline, false);
        let requests = paths.join(";");
        let timeout = self.timeout();
        let traced = if let Some(live) = &mut self.live {
            match live.request(&requests, patches, "dump", deadline, timeout) {
                Ok(trace) => Some(trace),
                Err(error) => {
                    eprintln!("[!] live harness failed ({error:#}); starting a fresh run");
                    self.live = None;
                    None
                }
            }
        } else {
            None
        };
        let mut trace = match traced {
            Some(trace) => trace,
            None => {
                let mut config = self.input.cfg.clone();
                config.insert("force_req".into(), requests.into());
                config.insert("force_buf".into(), patches.into());
                let settings = trace_settings(
                    self.input,
                    &self.once_file,
                    &config,
                    timeout.min(deadline.remaining()?),
                );
                self.harness
                    .run_with_cancel(settings, Some(deadline.cancel))
                    .context("run failed")?
            }
        };
        match trace.take_line("PROTOS") {
            Some(value) if value.starts_with("error:") => bail!("{}", trim(&value, 300)),
            Some(value) => Ok(value),
            None => bail!(
                "no protos ({})",
                trace
                    .body
                    .lines()
                    .find(|line| line.starts_with("-- run status: "))
                    .unwrap_or("?")
            ),
        }
    }
}

fn same_prototypes(a: &str, b: &str) -> Result<bool> {
    let a: Value = serde_json::from_str(a)?;
    let b: Value = serde_json::from_str(b)?;
    let ap = a["protos"]
        .as_object()
        .context("initial capture has no prototypes")?;
    let bp = b["protos"]
        .as_object()
        .context("live capture has no prototypes")?;
    fn identity(proto: &Value) -> (Option<u64>, Option<&str>) {
        (proto["__seq"].as_u64(), proto["__maker"]["s"].as_str())
    }
    fn sequence(protos: &Map<String, Value>) -> Vec<(Option<u64>, Option<&str>)> {
        let mut tags: Vec<_> = protos.values().map(identity).collect();
        tags.sort_unstable();
        tags
    }
    fn root<'a>(capture: &Value, protos: &'a Map<String, Value>) -> (Option<u64>, Option<&'a str>) {
        let root = &capture["root_callee"];
        if let Some(id) = root.as_str() {
            return protos.get(id).map_or((None, None), identity);
        }
        root.as_u64()
            .and_then(|id| protos.get(&id.to_string()))
            .map_or((None, None), identity)
    }
    Ok(ap.len() == bp.len()
        && sequence(ap) == sequence(bp)
        && root(&a, ap) == root(&b, bp)
        && a["proto_arg1"] == b["proto_arg1"])
}

fn trim(text: &str, limit: usize) -> &str {
    &text[..text
        .char_indices()
        .nth(limit)
        .map_or(text.len(), |(index, _)| index)]
}

fn send(session: &mut Session, message: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(message)?;
    bytes.push(b'\n');
    session.send(&bytes)
}

struct Best {
    stats: Stats,
    file: PathBuf,
    round: i64,
}

impl Best {
    fn score(&self) -> (u32, u32, Reverse<u32>) {
        (
            self.stats.errors,
            self.stats.fallbacks,
            Reverse(self.stats.functions),
        )
    }
}

pub fn run(
    harness: &Harness,
    config: &Input<'_>,
    worker: &mut Session,
    deadline: &Deadline<'_>,
    idle: Duration,
    checkpoint: &mut Option<Stats>,
) -> Result<Stats> {
    let mut runtime = Runtime::new(harness, config);
    if runtime.live_fetch() && fs::metadata(&config.ppath)?.len() >= LARGE_DUMP {
        runtime.open(deadline, true);
    }
    let max = i64::from(config.args.devirt_rounds).min(setting("DEVIRT_MAX_FULL_LIFTS", 4)?);
    let stall_limit = setting("DEVIRT_BLOCK_STALL", 3)?;
    let round_budget = setting::<f64>("DEVIRT_ROUND_BUDGET", 240.0)?;
    let start = Instant::now();
    let mut requested = BTreeSet::new();
    let mut last_patches = String::new();
    let mut stalled = 0;
    let mut best: Option<Best> = None;
    let mut last_round = 0;
    let text_path = appended(&config.dpath, ".round");
    let best_path = appended(&config.dpath, ".best");
    for round in 1..=max {
        last_round = round;
        deadline.remaining()?;
        if best.is_some() && round_budget != 0.0 && start.elapsed().as_secs_f64() >= round_budget {
            eprintln!("[*] constant-round time budget reached");
            break;
        }
        let time = Instant::now();
        eprintln!("[*] devirtualizing (round {round})...");
        send(
            worker,
            &json!({
                "command": "lift", "previous_patches": last_patches,
                "live_fetch": runtime.live_fetch()
            }),
        )?;
        let (stats, requests, patches, same_patches) = loop {
            let raw = worker.receive(b"\n", deadline, None, Some(idle))?;
            match serde_json::from_slice(&raw).context("invalid symbolic worker reply")? {
                Reply::Fetch { paths, patches } => {
                    let reply = runtime.fetch(&paths, &patches, deadline);
                    deadline.remaining()?;
                    let mut message = match reply {
                        Ok(value) => value,
                        Err(error) => format!("!{}", serde_json::to_string(&format!("{error:#}"))?),
                    };
                    message.push('\n');
                    worker.send(message.as_bytes())?;
                }
                Reply::Lift {
                    stats,
                    requests,
                    patches,
                    same_patches,
                } => {
                    break (stats, requests, patches, same_patches);
                }
                Reply::Finished => bail!("symbolic worker ended during a lift"),
            }
        };
        let new: Vec<_> = requests.difference(&requested).collect();
        eprintln!(
            "[*]   {} functions, {} unlifted blocks, {} unstructured jumps, {} new constant requests ({:.1}s)",
            stats.functions,
            stats.errors,
            stats.fallbacks,
            new.len(),
            time.elapsed().as_secs_f64()
        );
        if flag("DEVIRT_REQS") {
            for request in &new {
                eprintln!("[*]     request {request}");
            }
        }
        let score = (stats.errors, stats.fallbacks, Reverse(stats.functions));
        let improved = best.as_ref().is_none_or(|current| score < current.score());
        if improved {
            stalled = if best
                .as_ref()
                .is_none_or(|current| stats.errors < current.stats.errors)
            {
                0
            } else {
                stalled + 1
            };
            fs::copy(&text_path, &best_path)?;
            best = Some(Best {
                stats,
                file: best_path.clone(),
                round,
            });
        } else {
            stalled += 1;
        }
        if round == max
            || score.0 == 0 && score.1 == 0
            || stall_limit > 0 && stalled >= stall_limit
            || new.is_empty() && ((requested.is_empty() && requests.is_empty()) || same_patches)
        {
            break;
        }
        if round_budget != 0.0 && (start.elapsed() + time.elapsed()).as_secs_f64() >= round_budget {
            eprintln!("[*] keeping the best lift within the constant-round time budget");
            break;
        }
        if improved {
            let path = appended(&config.dpath, ".partial");
            let mut file = BufWriter::new(fs::File::create(path)?);
            writeln!(
                file,
                "-- Intermediate lift; constant rounds remained when it was saved."
            )?;
            std::io::copy(&mut fs::File::open(&best_path)?, &mut file)?;
            writeln!(file)?;
            file.flush()?;
            *checkpoint = Some(stats);
        }
        requested.extend(requests);
        last_patches = patches;
        let paths: Vec<_> = requested.iter().cloned().collect();
        let now = Instant::now();
        let mut force = |requests: &[String]| runtime.force(requests, &last_patches, deadline);
        let result = force(&paths).or_else(|error| {
            if !allocation_error(&error) {
                return Err(error);
            }
            if flag("DEVIRT_MERGE") {
                let base = serde_json::from_reader(BufReader::new(fs::File::open(&config.ppath)?))?;
                let mut merge = Merge::new(base)?;
                let todo: Vec<_> = paths
                    .iter()
                    .filter(|path| !merge.has(path))
                    .cloned()
                    .collect();
                let mut budget = setting("DEVIRT_MERGE_BUDGET", 64)?;
                let count = merge_fitting(&mut force, &todo, &mut budget, &mut merge);
                if count != 0 {
                    eprintln!("[*]   merge: decoded {count} new constants across fitting subsets");
                    return Ok(serde_json::to_string(&merge.finish())?);
                }
            } else if flag("DEVIRT_BISECT") {
                let mut budget = setting("DEVIRT_BISECT_BUDGET", 24)?;
                if let Some((picked, line)) = bisect(&mut force, &paths, &mut budget) {
                    eprintln!(
                        "[*]   decoded {} of {} requested constants",
                        picked.len(),
                        paths.len()
                    );
                    return Ok(line);
                }
            }
            Err(error)
        });
        if flag("DEVIRT_TIMING") {
            eprintln!("[*]   constant run {:.1}s", now.elapsed().as_secs_f64());
        }
        match result {
            Ok(line) => fs::write(&config.ppath, line)?,
            Err(error) => {
                eprintln!(
                    "[!] constant request run gave no protos: {}",
                    trim(&format!("{error:#}"), 400)
                );
                break;
            }
        }
    }
    let best = best.context("at least one full lift is required")?;
    if best.round != last_round {
        eprintln!("[*] selected lift from round {}", best.round);
    }
    send(worker, &json!({"command":"finish", "input":best.file}))?;
    let raw = worker.receive(b"\n", deadline, None, Some(idle))?;
    if !matches!(serde_json::from_slice(&raw)?, Reply::Finished) {
        bail!("symbolic worker failed to write final Luau");
    }
    Ok(best.stats)
}

fn allocation_error(error: &anyhow::Error) -> bool {
    format!("{error:#}").contains("block too big")
}

fn bisect(
    force: &mut impl FnMut(&[String]) -> Result<String>,
    requests: &[String],
    budget: &mut i64,
) -> Option<(Vec<String>, String)> {
    if *budget <= 0 || requests.is_empty() {
        return None;
    }
    *budget -= 1;
    match force(requests) {
        Ok(line) => return Some((requests.to_vec(), line)),
        Err(error) if requests.len() == 1 || !allocation_error(&error) => return None,
        Err(_) => {}
    }
    let (left, right) = requests.split_at(requests.len() / 2);
    let left = bisect(force, left, budget);
    let right = bisect(force, right, budget);
    match (left, right) {
        (Some(left), Some(right)) => {
            if *budget > 0 {
                *budget -= 1;
                let joined: Vec<_> = left.0.iter().chain(&right.0).cloned().collect();
                if let Ok(line) = force(&joined) {
                    return Some((joined, line));
                }
            }
            Some(if left.0.len() >= right.0.len() {
                left
            } else {
                right
            })
        }
        (left, right) => left.or(right),
    }
}

fn merge_fitting(
    force: &mut impl FnMut(&[String]) -> Result<String>,
    requests: &[String],
    budget: &mut i64,
    merge: &mut Merge,
) -> usize {
    if *budget <= 0 || requests.is_empty() {
        return 0;
    }
    *budget -= 1;
    match force(requests) {
        Ok(line) => match serde_json::from_str(&line)
            .context("invalid subset dump")
            .and_then(|dump| merge.subset(&dump))
        {
            Ok(count) => {
                eprintln!(
                    "[*]   merge: subset of {} fit -> +{count} constants",
                    requests.len()
                );
                count
            }
            Err(error) => {
                eprintln!("[!]   merge: subset merge failed ({error:#})");
                0
            }
        },
        Err(error) if requests.len() > 1 && allocation_error(&error) => {
            let (left, right) = requests.split_at(requests.len() / 2);
            merge_fitting(force, left, budget, merge) + merge_fitting(force, right, budget, merge)
        }
        Err(_) => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aligns_prototypes_by_creation_order_across_capture_processes() {
        let a = r#"{"root_callee":1,"protos":{"1":{"__seq":6,"__maker":{"s":"a"}},"4":{"__seq":9,"__maker":{"s":"b"}}}}"#;
        let b = r#"{"root_callee":3,"protos":{"2":{"__seq":9,"__maker":{"s":"b"}},"3":{"__seq":6,"__maker":{"s":"a"}}}}"#;
        assert!(same_prototypes(a, b).unwrap());
        assert!(
            !same_prototypes(a, &b.replace(r#""root_callee":3"#, r#""root_callee":2"#)).unwrap()
        );
    }
}
