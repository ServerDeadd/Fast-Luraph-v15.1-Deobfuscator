# Luraph v14 / v15 / v15.1 Deobfuscator

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

An offline Luau analysis tool. It identifies supported Luraph formats, captures their VM state, and lifts the recovered control flow into readable Luau for review. It can also produce a behavior trace. Use it on scripts you own or have permission to analyze.

The main CLI is written in Rust and supports Luraph v14, v15, and v15.1. Rust handles capture, constant-recovery rounds, and control-flow analysis. The native Walk can handle some dispatchers with one captured prototype and concrete state. Complex symbolic lifting and Luau generation still use Python or PyPy.

## Quick start on Windows

The repository includes the x64 Windows CLI and its Luau binaries in `bin/`. Install Python 3.10 or later for the symbolic engine. Node.js is only needed for the reference CLI and its tests.

~~~powershell
# A small, synthetic example that uses the Rust Walk
.\bin\luraph-deob.exe .\examples\dispatcher-v14.luau -o .\output\example.luau

# Recover, detect, or trace your own input
.\bin\luraph-deob.exe .\input.lua -o .\output\clean.luau
.\bin\luraph-deob.exe .\input.lua --detect
.\bin\luraph-deob.exe .\input.lua --no-devirt
~~~

By default, the tool writes the result to `output/<filename>` beside the input. The `-o` option applies to one input. The CLI may return a trace when it cannot lift an input. A trace can return exit code `0`. An `error("devirt:` marker identifies an unresolved part of a lifted result.

For a bot or a service, see the [CLI integration guide](docs/BOT-INTEGRATION.md).

## CLI options

| Option | Effect |
|---|---|
| `-o, --output <file>` | Set the output path for one input |
| `--detect` | Identify the format by inspecting the input text |
| `--no-devirt` | Capture a behavior trace |
| `--best` | Race several lifting candidates and keep the strongest result |
| `--debug` | Keep capture files and intermediate results |
| `--timeout <seconds>` | Set the wall-clock limit per Luau run. Default is 90 seconds |
| `--budget <seconds>` | Set the time budget inside the Luau environment. Default is 30 seconds |
| `--max-runs <n>` | Limit capture attempts. Default is 12 |
| `--devirt-rounds <n>` | Limit lifting rounds, subject to the per-candidate cap |
| `--cfg-json <json\|@file>` | Load offline harness configuration |

`PYTHON_BIN` selects the Python interpreter. `DEOB_PYPY` sets a PyPy path. With the default configuration, the CLI prefers PyPy when available for prototype captures of at least 2 MiB. `DEVIRT_MAX_FULL_LIFTS` defaults to 4 per candidate, and `DEOB_CANDIDATE_TIMEOUT_MS` defaults to 300,000 milliseconds.

## Build and test

Build Luau with Python, Git, CMake, and a C++ toolchain. On Windows, run the build in Developer PowerShell for Visual Studio with the C++ Build Tools installed. The main CLI build was verified with Rust 1.99.1. The build script pins [Luau 0.739](https://github.com/luau-lang/luau/releases/tag/0.739) and applies the patches used by the offline models.

~~~powershell
python build_luau.py --portable
cargo build --locked --release --manifest-path native/Cargo.toml
cargo test --locked --release --manifest-path native/Cargo.toml
python tests/run_samples.py --cli native/target/release/luraph-deob.exe
python tests/test_datatypes.py
~~~

On Linux, follow the source build with `python3` and pass `native/target/release/luraph-deob` to the tests. The binaries packaged here were validated on Windows x64. `npm test` runs the reference driver's tests with Node.js 18+ and Python available as `python`.

The default tests run synthetic dispatchers. If you have the original v15.1 regression fixtures locally, point the runner at their directory with `--samples <directory>`. Add `--large` to verify coverage and syntax for the large fixture.

## Benchmark

In the Windows comparison recorded before this release was packaged, each v15.1 input was run once per CLI with the same interpreter in each pair. The outputs were identical byte for byte. Times measure the whole CLI invocation. Block counts are from the control-flow graph before structuring.

| v15.1 sample | Node/Python reference | Rust CLI | Functions | Recovered blocks | Unresolved blocks |
|---|---:|---:|---:|---:|---:|
| `2153b779fa7a87f2` | 4.50 s | 4.38 s | 3 | 6 | 0 |
| `390ea6acb88b8f9f` | 3.48 s | 3.49 s | 1 | 1 | 0 |
| `cf96f658de290478` | 6.25 s | 5.72 s | 2 | 13 | 0 |
| `e20f3887d419069f` | 3.18 s | 3.28 s | 3 | 5 | 0 |
| `99ba879f8b2ec51c` | 179.15 s | 177.47 s | 665 | 7,685 | 3 |
| **Total** | **196.56 s** | **194.33 s** | **674** | **7,710** | **3** |

In a separate synthetic v14 test, the median dropped from 466 ms to 129 ms across seven runs per build, with the same output. That test uses the native Walk.

The bundled Windows rebuild recovered 665 functions from the large fixture, with 3 unresolved blocks and zero unstructured jumps. The output passed the Luau parser. That validation run took 213.68 s.

## Repository layout

| Path | Role |
|---|---|
| `native/` | Rust CLI, AST instrumentation, capture, constant rounds, native Walk, and graph analysis |
| `core/` | Symbolic VM lifting, control-flow reconstruction, and Luau generation |
| `runtime/` | Offline Luau harness and datatype models |
| `src/` and `deob.js` | Python worker bridge and Node CLI kept for comparison |
| `examples/` and `tests/` | A synthetic example, regression runner, and unit tests |

## License and credits

Project code is distributed under the [MIT License](LICENSE). The combined engine preserves the original copyright notice for caomod2077. The original README also credits serversadzzz.

See [third-party notices](THIRD-PARTY-NOTICES.md) for Luau, the Rust build, and the Unicode data. This project is independent of Luraph and Roblox.
