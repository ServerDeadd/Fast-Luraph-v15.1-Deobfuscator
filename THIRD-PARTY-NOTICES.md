# Third-party notices

The [project MIT license](LICENSE) covers the project code.

- The bundled `luau.exe` and `luau-ast.exe` build from [Luau 0.739](https://github.com/luau-lang/luau/releases/tag/0.739) with the local patches in [build_luau.py](build_luau.py). License files for [Luau](licenses/Luau.txt), [Lua](licenses/Lua.txt), and [Isocline](licenses/Isocline.txt) are included.
- `luraph-deob.exe` and `luraph_graph.dll` use the Rust standard library and the crates recorded in [Cargo.lock](native/Cargo.lock). See the [Rust copyright notices](licenses/rust/COPYRIGHT-library.html), [Rust MIT](licenses/rust/MIT.txt), [Rust Apache 2.0](licenses/rust/Apache-2.0.txt), and [crate notices](licenses/rust-dependencies.txt).
- `runtime/unicode_data.luau` contains tables generated from the Unicode 14.0.0 data exposed by Python's `unicodedata`. See the [Unicode data license](licenses/Unicode-3.0.txt).
- `runtime/roblox_api.luau` models the names and signatures from the Roblox API dump. Roblox and Luraph names identify the APIs and formats used by this independent project.
