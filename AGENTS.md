# ViMirror agent rules

- Single repo: MV3 extension, Rust WASM core in `crates/vimirror-core`, Rust signaling server in `crates/vimirror-server`. The local program is called the server, never a helper.
- Bootstrap 5, Lucide, and jQuery are vendored into the built extension. No CDN loads at runtime.
- No em dash character anywhere. Use plain hyphens.
- Code is self-documenting. Comments only where complex logic cannot explain itself.
- PascalCase types, snake_case variables and functions where the language allows. Match existing conventions.
- Strict contracts: no fallback coalescing on required fields, no dual-key fallback chains, never swallow errors into empty results, no injected defaults for stored entities, no redundant type coercions.
- Environment and server settings are explicit. No silent fallback URLs or ports in production paths. The extension settings page owns the server URL the user saved.
- Statements stay on one line unless they are multi-line collections or structured literals. If a line becomes a mega-line, refactor instead of wrapping.
- Opening braces stay on the same line. Blank lines separate logical groups like a human wrote them, never after every statement and never a dense wall.
- Verification artefacts, screenshots, and test profiles live outside the repo in the project-data folder.
- README is a project README, never a progress log.
- Small focused commits, pushed as they land.
- Never claim stream or control works without the two-profile Chromium proof.
