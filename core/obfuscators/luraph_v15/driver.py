import json
import os
import re
import sys
import time

import harness


def _force_run(rerun, cfg, req_list, bufs):
    """One forced-constant rerun -> (protos_line, err). protos_line is None on
    failure; err carries the reason (e.g. a luau 'block too big' from a constant
    whose decoded value is too large to allocate)."""
    c = dict(cfg)
    c["force_req"] = ";".join(req_list)
    c["force_buf"] = bufs
    body, err = rerun(c)
    if body is None:
        return None, "run failed: " + (err or "")[-300:]
    m = re.search(re.escape(harness.mark("PROTOS ")) + r"([^\n]*)\n", body)
    if not m:
        st = re.search(r"-- run status: [^\n]*", body)
        return None, "no protos (%s)" % (st.group(0) if st else "?")
    if m.group(1).startswith("error:"):
        return None, m.group(1)[:300]
    return m.group(1), None

def _force_bisect(rerun, cfg, req_list, bufs, budget):
    """Force as many of req_list's constants as fit without 'block too big'
    (one constant can decode to a value too large to hold). Returns
    (fitting_subset, protos_line) for the largest subset that decodes together;
    a poison constant is simply left lazy. `budget` is a 1-element list bounding
    the number of reruns (each is a full, slow trace)."""
    if budget[0] <= 0 or not req_list:
        return [], None
    budget[0] -= 1
    line, err = _force_run(rerun, cfg, req_list, bufs)
    if line is not None:
        return req_list, line
    if "block too big" not in (err or "") or len(req_list) <= 1:
        return [], None     # a single poison constant, or an unrelated error
    mid = len(req_list) // 2
    lreq, lline = _force_bisect(rerun, cfg, req_list[:mid], bufs, budget)
    rreq, rline = _force_bisect(rerun, cfg, req_list[mid:], bufs, budget)
    if lreq and rreq and budget[0] > 0:
        budget[0] -= 1
        line2, _ = _force_run(rerun, cfg, lreq + rreq, bufs)
        if line2 is not None:
            return lreq + rreq, line2       # union of both halves still fits
    if len(lreq) >= len(rreq):
        return (lreq, lline) if lreq else (rreq, rline)
    return (rreq, rline) if rreq else (lreq, lline)

# --- opt-in constant MERGE (DEVIRT_MERGE): recover every requested constant by
# forcing them in fitting subsets (bisecting around luau's single-allocation cap
# 'block too big') and unioning each subset's decoded `overrides` into one dump.
# Correct without id-alignment luck: overrides are keyed by stable request paths
# (proto pid + key chain), so the union dedups by path; a decoded value that
# references a FORCED-NEW table (tid > base_max) is copied with fresh,
# non-colliding ids and its references remapped, while refs to BASE tables
# (tid <= base_max, identical across same-trace dumps) stay as they are. Any
# override whose table closure is incomplete, or from a subset whose base region
# does not match (a fallback fresh re-trace with divergent ids), is skipped --
# it stays undecoded rather than ever becoming a wrong value. Feature is OFF by
# default, so production behaviour is unchanged.
def _ref_tids(v, acc):
    if isinstance(v, dict):
        if len(v) == 1 and isinstance(v.get("t"), int):
            acc.add(v["t"]); return
        for x in v.values():
            _ref_tids(x, acc)
    elif isinstance(v, list):
        for x in v:
            _ref_tids(x, acc)

def _remap_val(v, m):
    if isinstance(v, dict):
        if len(v) == 1 and isinstance(v.get("t"), int):
            return {"t": m.get(v["t"], v["t"])}
        return {k: _remap_val(x, m) for k, x in v.items()}
    if isinstance(v, list):
        return [_remap_val(x, m) for x in v]
    return v

def _remap_table(td, m):
    out = {}
    for k, val in td.items():
        if k == "arr":
            out["arr"] = [_remap_val(x, m) for x in val]
        elif k == "kv":
            out["kv"] = [[_remap_val(kk, m), _remap_val(vv, m)] for kk, vv in val]
        else:
            out[k] = val          # mt / mtf / late / n: tid-free scalars
    return out

def _base_fingerprint(tables, base_max):
    """(len arr, len kv) per base-region table: stable under forcing a constant
    (a decoded slot changes a value, not the array length), so a mismatch means
    the subset came from a different trace and its base-table refs cannot be
    trusted."""
    fp = {}
    for tid, td in tables.items():
        if int(tid) <= base_max:
            fp[int(tid)] = (len(td.get("arr", [])), len(td.get("kv", [])))
    return fp

def _merge_subset(base, sub, base_max, base_fp, have):
    """Union sub's decoded overrides into the base dump dict. Returns the count
    actually added (overrides already present, or ones needing an untrusted or
    incomplete table, are left out)."""
    sub_tables = sub.get("tables", {})
    if _base_fingerprint(sub_tables, base_max) != base_fp:
        print("[!]   merge: a subset's base region diverged (fresh re-trace?); skipping it",
              file=sys.stderr)
        return 0
    btables = base["tables"]
    cur_max = [max(int(t) for t in btables)]
    added = 0
    for path, val in sub.get("overrides", []):
        if path in have:
            continue
        need = set(); _ref_tids(val, need)
        new_needed = set()
        frontier = [t for t in need if t > base_max]
        ok = True
        while frontier:
            t = frontier.pop()
            if t in new_needed:
                continue
            new_needed.add(t)
            td = sub_tables.get(str(t))
            if td is None:
                ok = False; break
            refs = set()
            for x in td.get("arr", []):
                _ref_tids(x, refs)
            for kk, vv in td.get("kv", []):
                _ref_tids(kk, refs); _ref_tids(vv, refs)
            frontier.extend(t2 for t2 in refs if t2 > base_max and t2 not in new_needed)
        if not ok:
            continue              # incomplete closure: leave this one undecoded
        m = {}
        for t in sorted(new_needed):
            cur_max[0] += 1; m[t] = cur_max[0]
        for t in new_needed:
            btables[str(m[t])] = _remap_table(sub_tables[str(t)], m)
        base["overrides"].append([path, _remap_val(val, m)])
        have.add(path)
        added += 1
    return added

def _force_merge(rerun, cfg, req_list, bufs, base, budget):
    """Force req_list in fitting subsets and union every decoded override into
    `base` (a parsed dump dict). Returns the merged dump as a JSON string, or
    None if nothing new decoded."""
    have = {p for p, _ in base.get("overrides", [])}
    base.setdefault("overrides", [])
    base_max = max(int(t) for t in base["tables"])
    base_fp = _base_fingerprint(base["tables"], base_max)
    total = [0]
    todo = [r for r in req_list if r not in have]

    def go(sub):
        if budget[0] <= 0 or not sub:
            return
        budget[0] -= 1
        line, err = _force_run(rerun, cfg, sub, bufs)
        if line is not None:
            try:
                got = _merge_subset(base, json.loads(line), base_max, base_fp, have)
                total[0] += got
                print("[*]   merge: subset of %d fit -> +%d constants (%d total, budget %d left)"
                      % (len(sub), got, total[0], budget[0]), file=sys.stderr)
            except Exception as e:
                print("[!]   merge: subset merge failed (%s)" % str(e)[:200], file=sys.stderr)
            return
        if "block too big" not in (err or "") or len(sub) <= 1:
            return                # a single poison constant, or an unrelated error
        mid = len(sub) // 2
        go(sub[:mid]); go(sub[mid:])

    go(todo)
    if total[0] == 0:
        return None
    print("[*]   merge: decoded %d new constants across fitting subsets "
          "(%d requested, %d already present)"
          % (total[0], len(req_list), len(req_list) - len(todo)), file=sys.stderr)
    return json.dumps(base)

def devirtualize(job, ppath, dpath, cfg, rerun, chunk_paths, fetch, lifter):
    """Keep the most complete lift while resolving newly discovered constants."""
    requested = set()
    last_bufs = ""
    best = None
    stalled = 0
    start = time.monotonic()
    max_lifts = int(os.environ.get("DEVIRT_MAX_FULL_LIFTS", "4"))
    stall_limit = int(os.environ.get("DEVIRT_BLOCK_STALL", "3"))
    round_budget = float(os.environ.get("DEVIRT_ROUND_BUDGET", "240"))
    rounds = min(job.args.devirt_rounds, max_lifts)

    for rnd in range(1, rounds + 1):
        if best and round_budget and time.monotonic() - start >= round_budget:
            print("[*] constant-round time budget reached", file=sys.stderr)
            break
        t0 = time.monotonic()
        print("[*] devirtualizing (round %d)..." % rnd, file=sys.stderr)
        text, stats, reqs, bufs = lifter.run_big_stack(
            lifter.lift_program, job.source_path, ppath, chunk_paths, fetch)
        score = (stats["errors"], stats["fallbacks"], -stats["functions"])
        new = reqs - requested
        print("[*]   %d functions, %d unlifted blocks, %d unstructured jumps, %d new constant requests (%.1fs)"
              % (stats["functions"], stats["errors"], stats["fallbacks"], len(new), time.monotonic() - t0),
              file=sys.stderr)
        if os.environ.get("DEVIRT_REQS"):
            for req in sorted(new):
                print("[*]     request %s" % req, file=sys.stderr)
        if best is None or score < best[0]:
            stalled = 0 if best is None or score[0] < best[0][0] else stalled + 1
            best = (score, text, stats, rnd)
        else:
            stalled += 1
        if (rnd == rounds or score[:2] == (0, 0) or
                (stall_limit > 0 and stalled >= stall_limit) or
                (not new and (not (requested | reqs) or lifter.same_patches(last_bufs, bufs)))):
            break
        now = time.monotonic()
        if round_budget and (now - start) + (now - t0) >= round_budget:
            print("[*] keeping the best lift within the constant-round time budget", file=sys.stderr)
            break

        if best[3] == rnd:
            job.write(dpath + ".partial", "-- Intermediate lift; constant rounds remained when it was saved.\n"
                      + best[1] + "\n")
            print(json.dumps({key: best[2][key] for key in ("errors", "fallbacks", "functions")}), flush=True)
        requested |= reqs
        last_bufs = bufs
        req_list = sorted(requested)
        t0 = time.monotonic()
        line, err = _force_run(rerun, cfg, req_list, bufs)
        if line is None and "block too big" in (err or ""):
            if os.environ.get("DEVIRT_MERGE"):
                try:
                    with open(ppath, encoding="utf-8") as f:
                        base = json.load(f)
                    budget = [int(os.environ.get("DEVIRT_MERGE_BUDGET", "64"))]
                    line = _force_merge(rerun, cfg, req_list, bufs, base, budget)
                except (OSError, ValueError, KeyError) as exc:
                    print("[!] constant merge failed: %s" % exc, file=sys.stderr)
            elif os.environ.get("DEVIRT_BISECT"):
                budget = [int(os.environ.get("DEVIRT_BISECT_BUDGET", "24"))]
                kept, line = _force_bisect(rerun, cfg, req_list, bufs, budget)
                if line is not None:
                    print("[*] decoded %d of %d requested constants" % (len(kept), len(req_list)), file=sys.stderr)
        if os.environ.get("DEVIRT_TIMING"):
            print("[*]   constant run %.1fs" % (time.monotonic() - t0), file=sys.stderr)
        if line is None:
            print("[!] constant request run gave no protos: " + (err or "?")[:400], file=sys.stderr)
            break
        with open(ppath, "w", encoding="utf-8", newline="\n") as f:
            f.write(line)

    if best is None:
        raise ValueError("at least one full lift is required")
    _, text, stats, kept_round = best
    if kept_round != rnd:
        print("[*] selected lift from round %d" % kept_round, file=sys.stderr)
    job.write(dpath, lifter.finish_text(text) + "\n")
    return stats


def lift(job, luau, patched, cfg, chunks, path2d, run_text, ppath, dpath, chunk_paths, lifter):
    """Start the live Luau session only when the lifter needs another constant."""
    timeout = job.args.timeout
    server = None
    tried_server = False

    def live_server():
        nonlocal server, tried_server
        if tried_server or os.environ.get("DEOB_NO_SERVE"):
            return server
        tried_server = True
        server = harness.HarnessServer(luau, patched, cfg, chunks, path2d)
        first, err = server.reply(timeout)
        served = harness.trace_text(first) if first is not None else None
        if os.environ.get("DEOB_SERVE_DIFF") and served is not None:
            job.write(job.path(".serve_run.txt"), run_text)
            job.write(job.path(".serve_served.txt"), served)
        if served is None or not harness.same_trace(served, run_text):
            reason = (err or "no reply")[-300:] if served is None else "trace differs from the initial run"
            print("[!] live harness unavailable (%s); using offline constant rounds" % reason, file=sys.stderr)
            server.close()
            server = None
        return server

    def fetch(paths, bufs):
        current = live_server()
        if current is None:
            raise RuntimeError("live harness unavailable")
        return current.fetch(paths, bufs, timeout)

    def rerun(c):
        nonlocal server
        current = live_server()
        if current is not None:
            body, err = current.request(c, timeout)
            if body is not None:
                return body, None
            print("[!] live harness failed (%s); starting a fresh run" % (err or "no reply")[-300:], file=sys.stderr)
            current.close()
            server = None
        return harness.run_once(luau, patched, c, job.path(".constant_round.harness.luau"),
                                timeout, chunks, path2d)

    live_fetch = None if os.environ.get("DEOB_NO_FETCH") or os.environ.get("DEOB_NO_SERVE") else fetch
    try:
        return devirtualize(job, ppath, dpath, cfg, rerun, chunk_paths, live_fetch, lifter)
    finally:
        if server is not None:
            server.close()
