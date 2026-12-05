"""Verify Luraph lifting with synthetic v14 and reference v15.1 fixtures."""

import argparse
import os
from pathlib import Path
import re
import subprocess
import tempfile
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
LUAU = ROOT / "bin" / ("luau.exe" if os.name == "nt" else "luau")
LUAU_AST = ROOT / "bin" / ("luau-ast.exe" if os.name == "nt" else "luau-ast")
KNOWN_SMALL = (
    "2153b779fa7a87f2",
    "390ea6acb88b8f9f",
    "cf96f658de290478",
    "e20f3887d419069f",
)


def recover(cli, samples, name, directory, timeout):
    out = directory / (name + ".luau")
    source = samples / (name + "_obfuscated.lua")
    start = perf_counter()
    run = subprocess.run([*cli, source, "-o", out],
                         capture_output=True, timeout=timeout, check=False)
    duration = perf_counter() - start
    if run.returncode or not out.is_file():
        raise AssertionError(run.stderr.decode("utf-8", "replace"))
    return out, duration, run.stderr


def run_sample(cli, samples, name, directory):
    out, duration, diagnostics = recover(cli, samples, name, directory, 120)
    reference = samples / (name + "_Deobfuscated.lua")
    result = out.read_bytes()
    if b"error(\"devirt:" in result or b"Runtime trace follows." in result:
        raise AssertionError(diagnostics.decode("utf-8", "replace"))
    if result == reference.read_bytes():
        print(f"{name} byte-identical ({duration:.2f}s)", flush=True)
        return

    # Evaluate the small fixtures with only the globals their reference code uses.
    # The large Roblox fixture has external side effects and is not run here.
    rendered = []
    wrapper = directory / "compare.luau"
    for file in (reference, out):
        source = file.read_text(encoding="utf-8")
        depth = 0
        while "]" + "=" * depth + "]" in source:
            depth += 1
        delim = "=" * depth
        wrapper.write_text(
            f"local script = assert(loadstring([{delim}[\n{source}]{delim}]))\n"
            "setfenv(script, { type = type, bit32 = bit32, table = table, "
            "setmetatable = setmetatable, print = print, assert = assert })\n"
            "script()\n",
            encoding="utf-8",
        )
        result = subprocess.run([LUAU, wrapper], capture_output=True, timeout=10, check=True)
        rendered.append(result.stdout)
    if rendered[0] != rendered[1]:
        raise AssertionError(f"{name}: expected stdout {rendered[0]!r}, received {rendered[1]!r}")
    print(f"{name} matching behavior ({duration:.2f}s)", flush=True)


def run_large(cli, samples, directory):
    name = "99ba879f8b2ec51c"
    out, duration, diagnostics = recover(cli, samples, name, directory, 330)
    counts = re.findall(rb"(\d+) functions, (\d+) unlifted blocks", diagnostics)
    if not counts or max(int(functions) for functions, _ in counts) < 600:
        raise AssertionError("the large fixture produced fewer than 600 lifted functions")
    subprocess.run([LUAU_AST, out], stdout=subprocess.DEVNULL, timeout=20, check=True)
    markers = out.read_bytes().count(b'error("devirt:')
    runtime = "PyPy" if b"lift runtime: PyPy" in diagnostics else "Python"
    print(f"{name} parsed as Luau, {markers} unresolved blocks ({duration:.2f}s, {runtime})", flush=True)


def run_v14(cli, directory, native=False):
    source = ROOT / "examples" / "dispatcher-v14.luau"
    out = directory / "v14.luau"
    env = os.environ.copy()
    if native:
        env["PYTHON_BIN"] = str(directory / "missing-python")
    run = subprocess.run([*cli, source, "-o", out], env=env,
                         capture_output=True, timeout=25, check=True)
    if b"1 functions, 0 unlifted blocks" not in run.stderr:
        raise AssertionError(run.stderr.decode("utf-8", "replace"))
    result = subprocess.run([LUAU, out], capture_output=True, timeout=10, check=True)
    if result.stdout.strip() != b"v14 probe":
        raise AssertionError(result.stdout)
    if native and b"native Walk" not in run.stderr:
        raise AssertionError("the Rust CLI did not lift the closed v14 dispatcher natively")
    print("v14 repeat dispatcher lifted" + (" in Rust" if native else ""), flush=True)


def run_native_dispatch(cli, directory, version):
    source = directory / "closed_dispatch.lua"
    source.write_text(
        f"-- This file was protected using Luraph Obfuscator v{version} [https://lura.ph/]\n"
        "local function make(env, proto)\n"
        "    local ops, values = proto[1], proto[2]\n"
        "    local vm\n"
        "    vm = function(...)\n"
        "        local pc, total = 1, 0\n"
        "        repeat\n"
        "            local op = ops[pc]\n"
        "            if op == 1 then total += values[pc]\n"
        '            elseif op == 2 then print("sum", total)\n'
        '            elseif op == 3 then return 17, "ok" end\n'
        "            pc += 1\n"
        "        until false\n"
        "    end\n"
        "    return vm\n"
        "end\n"
        "make({}, {{1,1,2,3},{2,4}})()\n",
        encoding="utf-8",
    )
    out = directory / "closed_dispatch.luau"
    env = dict(os.environ, PYTHON_BIN=str(directory / "missing-python"))
    run = subprocess.run([*cli, source, "-o", out], env=env,
                         capture_output=True, timeout=25, check=True)
    if b"native Walk: 1 functions, 0 unlifted blocks" not in run.stderr:
        raise AssertionError(run.stderr.decode("utf-8", "replace"))
    original, recovered = (subprocess.run([LUAU, file], capture_output=True,
                                           timeout=10, check=True).stdout for file in (source, out))
    if original != recovered or recovered.strip() != b"sum\t6":
        raise AssertionError((original, recovered))
    print(f"v{version} concrete VM lifted in Rust with matching accumulator output", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, help="path to the Rust executable")
    parser.add_argument("--samples", type=Path, help="directory containing the original v15.1 regression fixtures")
    parser.add_argument("--large", action="store_true", help="also check the large fixture without executing its output")
    args = parser.parse_args()
    if args.large and args.samples is None:
        parser.error("--large requires --samples")
    cli = [args.cli.resolve(strict=True)] if args.cli else ["node", ROOT / "deob.js"]
    with tempfile.TemporaryDirectory() as directory:
        run_v14(cli, Path(directory), native=args.cli is not None)
        if args.cli:
            for version in ("14.9", "15.1"):
                run_native_dispatch(cli, Path(directory), version)
        if args.samples is not None:
            for name in KNOWN_SMALL:
                run_sample(cli, args.samples, name, Path(directory))
        if args.large:
            run_large(cli, args.samples, Path(directory))
