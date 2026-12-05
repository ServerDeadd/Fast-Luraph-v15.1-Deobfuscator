from contextlib import redirect_stdout
import json
import os
from pathlib import Path
import sys
import traceback
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "core"))


def engine(config):
    if "v14" in config["obfuscator"].lower():
        from obfuscators.luraph_v14 import devirt
    else:
        from obfuscators.luraph_v15 import devirt
    return devirt


def pipeline(path):
    from obfuscators.base import Job
    from obfuscators.luraph_v15.driver import lift

    with open(path, encoding="utf-8") as f:
        config = json.load(f)
    lifter = engine(config)
    job = Job(config["source_path"], SimpleNamespace(**config["args"]),
              config["trace_path"], config["debug"])

    def run():
        return lift(job, config["luau_exe"], config["patched"], config["cfg"], config["chunks"],
                    config["path2d"], config["run_text"], config["ppath"], config["dpath"],
                    config["chunk_paths"], lifter)

    profile = os.environ.get("DEOB_PROFILE")
    if profile:
        import cProfile
        profiler = cProfile.Profile()
        try:
            stats = profiler.runcall(run)
        finally:
            profiler.dump_stats(profile)
    else:
        stats = run()
    print(json.dumps({key: stats[key] for key in ("errors", "fallbacks", "functions")}))


def symbolic_worker(path):
    with open(path, encoding="utf-8") as f:
        config = json.load(f)
    control_in, control_out = sys.stdin.buffer, sys.stdout.buffer

    def send(message):
        control_out.write(json.dumps(message, ensure_ascii=True).encode("ascii") + b"\n")
        control_out.flush()

    def fetch(paths, patches):
        send({"type": "fetch", "paths": paths, "patches": patches})
        raw = control_in.readline()
        if not raw:
            raise EOFError("constant session ended")
        if raw.startswith(b"!"):
            raise RuntimeError(json.loads(raw[1:]))
        return raw.decode("utf-8")

    with redirect_stdout(sys.stderr):
        lifter = engine(config)
        requested = set()
        for raw in control_in:
            command = json.loads(raw)
            if command["command"] == "lift":
                text, stats, requests, patches = lifter.run_big_stack(
                    lifter.lift_program, config["source_path"], config["ppath"],
                    config["chunk_paths"], fetch if command["live_fetch"] else None)
                same = bool(requested or requests) and not (requests - requested) and lifter.same_patches(
                    command["previous_patches"], patches)
                requested.update(requests)
                with open(config["dpath"] + ".round", "w", encoding="utf-8", newline="\n") as f:
                    f.write(text)
                send({"type": "lift", "stats": stats, "requests": sorted(requests),
                      "patches": patches, "same_patches": same})
            elif command["command"] == "finish":
                with open(command["input"], encoding="utf-8", newline="") as f:
                    text = f.read()
                with open(config["dpath"], "w", encoding="utf-8", newline="\n") as f:
                    f.write(lifter.finish_text(text) + "\n")
                send({"type": "finished"})
                return
            else:
                raise ValueError("unknown symbolic worker command")


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("pipeline", "worker"):
        sys.exit("Usage: devirt_bridge.py {pipeline|worker} <config.json>")
    try:
        if sys.argv[1] == "pipeline":
            pipeline(sys.argv[2])
        elif profile := os.environ.get("DEOB_PROFILE"):
            import cProfile
            profiler = cProfile.Profile()
            try:
                profiler.runcall(symbolic_worker, sys.argv[2])
            finally:
                profiler.dump_stats(profile)
        else:
            symbolic_worker(sys.argv[2])
    except MemoryError:
        sys.exit("[!] Python lift ran out of memory")
    except Exception as exc:
        print("[!] lift failed: %s: %s" % (type(exc).__name__, exc), file=sys.stderr)
        if os.environ.get("DEVIRT_TB"):
            traceback.print_exc()
        sys.exit(1)
