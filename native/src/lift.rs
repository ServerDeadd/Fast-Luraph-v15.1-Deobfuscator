use crate::capture::{Chunks, Harness, appended, latin1};
use crate::process::{self, Deadline, Session};
use crate::rounds;
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Map, Value, json};
use std::cmp::Reverse;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{OnceLock, mpsc};
use std::thread;
use std::time::{Duration, Instant};

pub const LARGE_DUMP: u64 = 2 * 1024 * 1024;

#[derive(Clone, Serialize)]
pub struct Input<'a> {
    pub source_path: &'a Path,
    pub trace_path: PathBuf,
    pub debug: bool,
    pub obfuscator: &'static str,
    pub luau_exe: &'a Path,
    #[serde(serialize_with = "serialize_source")]
    pub patched: &'a [u8],
    pub cfg: &'a Map<String, Value>,
    #[serde(serialize_with = "serialize_chunks")]
    pub chunks: &'a Chunks,
    pub path2d: &'a Value,
    pub run_text: &'a str,
    pub ppath: PathBuf,
    pub dpath: PathBuf,
    pub chunk_paths: &'a [PathBuf],
    pub args: Arguments,
}

fn serialize_source<S: Serializer>(source: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&latin1(source))
}

fn serialize_chunks<S: Serializer>(chunks: &Chunks, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_map(chunks.iter().map(|(name, bytes)| (name, latin1(bytes))))
}

#[derive(Clone, Serialize)]
pub struct Arguments {
    pub timeout: u64,
    pub devirt_rounds: u32,
}

#[derive(Clone, Copy, Deserialize)]
pub struct Stats {
    pub errors: u32,
    pub fallbacks: u32,
    pub functions: u32,
}

struct Candidate {
    label: String,
    exe: OsString,
    seed: Option<OsString>,
    pypy: bool,
}

struct Run<'a> {
    candidate: Candidate,
    tag: String,
    config: Input<'a>,
    config_file: PathBuf,
}

struct Completed {
    stats: Stats,
    path: PathBuf,
    partial: bool,
}

static PYTHON: OnceLock<OsString> = OnceLock::new();

fn enabled(key: &str) -> Option<OsString> {
    env::var_os(key).filter(|value| !value.is_empty())
}

fn python() -> Result<OsString> {
    if let Some(exe) = enabled("PYTHON_BIN").or_else(|| PYTHON.get().cloned()) {
        return Ok(exe);
    }
    let system = if cfg!(windows) {
        &["python", "py", "python3"][..]
    } else {
        &["python3", "python"][..]
    };
    for name in system {
        let ok = process::hidden(&mut Command::new(name))
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success());
        if ok {
            let exe = OsString::from(name);
            let _ = PYTHON.set(exe.clone());
            return Ok(exe);
        }
    }
    bail!("Python not found. Install Python 3.10+ or set PYTHON_BIN for the compatibility lifter.")
}

fn candidates(root: &Path, best: bool, bytes: u64) -> Result<Vec<Candidate>> {
    let pypy = [
        enabled("DEOB_PYPY").map(PathBuf::from),
        Some(root.join("pypy/pypy3.exe")),
        Some(root.join("pypy/bin/pypy3")),
        root.parent().map(|root| root.join("pypy/bin/pypy3")),
        enabled("LOCALAPPDATA")
            .map(|root| PathBuf::from(root).join("LuraphUnified/PyPy/pypy3.exe")),
    ]
    .into_iter()
    .flatten()
    .find(|candidate| candidate.is_file())
    .map(PathBuf::into_os_string);

    let fast = env::var("DEOB_FAST").ok();
    let race =
        best || fast.as_deref() == Some("0") || env::var("DEOB_PARALLEL").as_deref() == Ok("1");
    let prefer_pypy = pypy.is_some()
        && (enabled("DEOB_PYPY").is_some()
            || (enabled("PYTHON_BIN").is_none() && (race || bytes >= LARGE_DUMP)));
    let default = if prefer_pypy {
        "pypy:1,python:1,python:2"
    } else {
        "python:1,python:2,python:3"
    };
    let spec = env::var("DEOB_PY_CANDIDATES")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| default.to_owned());
    let labels = spec.split(',').map(str::trim).filter(|spec| {
        !spec.is_empty() && (spec.split(':').next() != Some("pypy") || pypy.is_some())
    });
    let mut result = Vec::new();
    for label in labels {
        let mut fields = label.split(':');
        let kind = fields.next().unwrap_or_default();
        let seed = fields
            .next()
            .filter(|seed| !seed.is_empty())
            .map(OsString::from);
        let pypy_candidate = kind == "pypy";
        let exe = if pypy_candidate {
            pypy.clone().context("PyPy executable is unavailable")?
        } else {
            python()?
        };
        let seed = seed.or_else(|| {
            if pypy_candidate {
                Some("0".into())
            } else {
                enabled("PYTHONHASHSEED")
            }
        });
        result.push(Candidate {
            label: label.to_owned(),
            exe,
            seed,
            pypy: pypy_candidate,
        });
        if !race || fast.as_deref() == Some("1") {
            break;
        }
    }
    if result.is_empty() {
        result.push(Candidate {
            label: "python".to_owned(),
            exe: python()?,
            seed: enabled("PYTHONHASHSEED"),
            pypy: false,
        });
    }
    Ok(result)
}

fn limit(key: &str, default: u64) -> Duration {
    let millis = env::var(key)
        .ok()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .map_or(default, |value| (value as u64).clamp(10_000, 600_000));
    Duration::from_millis(millis)
}

fn execute(
    harness: &Harness,
    bridge: &Path,
    run: &Run<'_>,
    cancel: &AtomicBool,
) -> Result<Completed> {
    let mut command = Command::new(&run.candidate.exe);
    command
        .arg("-u")
        .arg(bridge)
        .arg("worker")
        .arg(&run.config_file)
        .env("PYTHONDONTWRITEBYTECODE", "1");
    if let Ok(exe) = env::current_exe() {
        let dll = exe.with_file_name(format!(
            "{}luraph_graph{}",
            env::consts::DLL_PREFIX,
            env::consts::DLL_SUFFIX
        ));
        if dll.is_file() && env::var_os("DEOB_NATIVE_GRAPH").is_none() {
            command.env("DEOB_NATIVE_GRAPH", dll);
        }
    }
    if let Some(seed) = &run.candidate.seed {
        command.env("PYTHONHASHSEED", seed);
    }
    if !run.tag.is_empty()
        && let Some(mut name) = enabled("DEOB_PROFILE")
    {
        name.push(&run.tag);
        command.env("DEOB_PROFILE", name);
    }
    let deadline = Deadline {
        start: Instant::now(),
        hard: limit("DEOB_CANDIDATE_TIMEOUT_MS", 300_000),
        cancel,
    };
    let idle = limit("DEOB_CANDIDATE_IDLE_TIMEOUT_MS", 180_000);
    let mut checkpoint = None;
    let result = (|| {
        let mut worker = Session::start(&mut command, true)?;
        let stats = rounds::run(
            harness,
            &run.config,
            &mut worker,
            &deadline,
            idle,
            &mut checkpoint,
        )?;
        let status = worker.wait(&deadline)?;
        if !status.success() || !run.config.dpath.is_file() {
            bail!("symbolic worker ended with {status}");
        }
        Ok(stats)
    })();
    let (stats, path, partial) = match (result, checkpoint) {
        (Ok(stats), _) => (stats, run.config.dpath.clone(), false),
        (Err(error), Some(stats)) if !cancel.load(Ordering::Relaxed) => {
            eprintln!("[!] candidate interrupted: {error:#}");
            (stats, appended(&run.config.dpath, ".partial"), true)
        }
        (Err(error), _) => return Err(error),
    };
    if stats.functions == 0 {
        bail!("no functions recovered");
    }
    Ok(Completed {
        stats,
        path,
        partial,
    })
}

fn race(
    root: &Path,
    harness: &Harness,
    original: &Input<'_>,
    base: &Path,
    candidates: Vec<Candidate>,
) -> Result<()> {
    let multiple = candidates.len() > 1;
    let runs: Vec<_> = candidates
        .into_iter()
        .enumerate()
        .map(|(i, candidate)| {
            let tag = if multiple {
                format!(".c{i}")
            } else {
                String::new()
            };
            let mut config = original.clone();
            config.trace_path = appended(&original.trace_path, &tag);
            config.ppath = appended(&original.ppath, &tag);
            config.dpath = appended(&original.dpath, &tag);
            Run {
                candidate,
                config,
                config_file: appended(base, &format!(".cfg{tag}.json")),
                tag,
            }
        })
        .collect();

    let report: Result<()> = (|| {
        for run in &runs {
            if multiple {
                fs::copy(&original.ppath, &run.config.ppath)?;
            }
            let file = fs::File::create(&run.config_file)?;
            if enabled("DEOB_KEEP_CFG").is_some() {
                serde_json::to_writer(file, &run.config)?;
            } else {
                serde_json::to_writer(
                    file,
                    &json!({
                        "obfuscator": run.config.obfuscator, "source_path": run.config.source_path,
                        "ppath": run.config.ppath, "dpath": run.config.dpath,
                        "chunk_paths": run.config.chunk_paths
                    }),
                )?;
            }
        }
        let bridge = root.join("src/devirt_bridge.py");
        let cancel = AtomicBool::new(false);
        let mut results = if multiple {
            thread::scope(|scope| {
                let (tx, rx) = mpsc::channel();
                for (index, run) in runs.iter().enumerate() {
                    let (tx, cancel, bridge) = (tx.clone(), &cancel, &bridge);
                    scope.spawn(move || {
                        let _ = tx.send((index, execute(harness, bridge, run, cancel)));
                    });
                }
                drop(tx);
                let mut completed = Vec::with_capacity(runs.len());
                for (index, status) in rx {
                    if status.as_ref().is_ok_and(|result| {
                        !result.partial && result.stats.errors == 0 && result.stats.fallbacks == 0
                    }) {
                        cancel.store(true, Ordering::Relaxed);
                    }
                    completed.push((index, status));
                }
                completed
            })
        } else {
            vec![(0, execute(harness, &bridge, &runs[0], &cancel))]
        };

        // A complete candidate wins when it finishes, just as in the Node runner.
        let first_complete = results.iter().position(|(_, status)| {
            status
                .as_ref()
                .is_ok_and(|v| !v.partial && v.stats.errors == 0 && v.stats.fallbacks == 0)
        });
        let winner = first_complete.or_else(|| {
            results
                .iter()
                .enumerate()
                .filter_map(|(pos, (index, status))| {
                    let result = status.as_ref().ok()?;
                    Some((
                        (
                            result.stats.errors,
                            result.stats.fallbacks,
                            Reverse(result.stats.functions),
                            result.partial,
                            *index,
                        ),
                        pos,
                    ))
                })
                .min_by_key(|(score, _)| *score)
                .map(|(_, index)| index)
        });
        let Some(winner) = winner else {
            let reasons = results
                .iter()
                .filter_map(|(i, status)| {
                    status
                        .as_ref()
                        .err()
                        .map(|error| format!("{}: {error:#}", runs[*i].candidate.label))
                })
                .collect::<Vec<_>>();
            bail!("{}", reasons.join(", "));
        };
        let (index, result) = results.swap_remove(winner);
        let result = result?;
        if result.path != original.dpath {
            fs::copy(&result.path, &original.dpath)?;
        }
        if result.partial {
            eprintln!("[!] using the last completed lift after a candidate interruption");
        }
        if multiple {
            if original.debug {
                fs::copy(&runs[index].config.ppath, &original.ppath)?;
            }
            eprintln!(
                "[*] selected {} ({} functions, {} unlifted blocks)",
                runs[index].candidate.label, result.stats.functions, result.stats.errors
            );
        }
        Ok(())
    })();

    for run in runs {
        for suffix in [".round", ".best"] {
            let _ = fs::remove_file(appended(&run.config.dpath, suffix));
        }
        if multiple {
            let _ = fs::remove_file(&run.config.ppath);
            let _ = fs::remove_file(&run.config.dpath);
        }
        if !original.debug {
            let _ = fs::remove_file(appended(&run.config.dpath, ".partial"));
        }
        if enabled("DEOB_KEEP_CFG").is_none() {
            let _ = fs::remove_file(&run.config_file);
        }
    }
    report
}

pub fn run(
    root: &Path,
    harness: &Harness,
    config: &Input<'_>,
    base: &Path,
    best: bool,
) -> Result<()> {
    let candidates = candidates(root, best, fs::metadata(&config.ppath)?.len())?;
    let using_pypy = candidates.len() == 1 && candidates[0].pypy;
    if using_pypy {
        eprintln!("[*] lift runtime: PyPy");
    }
    match race(root, harness, config, base, candidates) {
        Err(error) if using_pypy && enabled("DEOB_PY_CANDIDATES").is_none() => {
            eprintln!("[!] PyPy failed ({error:#}); retrying with CPython");
            race(
                root,
                harness,
                config,
                base,
                vec![Candidate {
                    label: "python:1".to_owned(),
                    exe: python()?,
                    seed: Some("1".into()),
                    pypy: false,
                }],
            )
        }
        result => result,
    }
}
