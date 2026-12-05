# Integrate the CLI with a bot

Use `bin/luraph-deob.exe` on Windows or the `luraph-deob` binary you built with Cargo. Point `DEOB_ROOT` at a checkout containing `bin/`, `runtime/`, `protocol.json`, `core/`, and `src/devirt_bridge.py`. Keep the Rust graph library beside the executable. Complex inputs use Python or PyPy, including when the bot itself uses another language.

## Run one job

1. Save the attachment as `input.lua` or `input.luau` in an isolated temporary directory. Use absolute paths and choose the filenames yourself.
2. Spawn the executable directly with `[inputPath, "-o", outputPath]` as the argument list. Capture `stderr` for diagnostics. Detection is a separate invocation with `[inputPath, "--detect"]` and writes tab-separated fields to `stdout`.
3. Give the subprocess an end-to-end timeout and cancel its process tree if the job expires. The lifting candidate alone has a default limit of 300 seconds. Read the result before cleaning up the directory.
4. Return the resulting file as a text attachment. Treat the input and output as data.

## Classify the output

| Result | Signal |
|---|---|
| Failed | Nonzero exit code or missing output file |
| Behavior trace | `--no-devirt`, detection ID `generic`, or the file begins with `-- Devirtualization unavailable. Runtime trace follows.` |
| Partial lift | The file begins with `-- Intermediate lift; constant rounds remained when it was saved.` or contains a marker such as `error("devirt:` |
| Recovered code | The lifting process produced a file without those trace or partial markers |

Exit code `0` indicates a result was written. The result can be a trace. Detection IDs include `luraph_v14`, `luraph_v15` (including v15.1), `luarmor_client` (detection only), and `generic`. Per-round diagnostics are plain text and the CLI may keep an earlier round with better coverage.

For bot deployments, run the CLI in a restricted worker account or container. Keep access to bot credentials and unrelated files outside that worker. The CLI executes the input in its offline Luau harness.
