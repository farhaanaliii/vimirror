# ViMirror agent rules

- Single repo: MV3 extension, web viewer in `web/`, shared vanilla JS core in `extension/scripts/core.js`, and one user-facing ViMirror GPUI app in `crates/vimirror` plus its own core shared library in `crates/vimirror-core` (`vimirror_core.dll` on Windows, `libvimirror_core.so` on Linux). The signaling server lives in that DLL and runs inside the GUI process, never as a separate program or CLI. Installer and packages ship the GUI exe, the core DLL beside it, `web/`, and `data/` extension zip. The web viewer is view and control only, never server administration. ViMirror starts and manages its internal server and web viewer, and extracts the extension zip from `data/` to a user chosen folder. Web files are never embedded in the binary, ViMirror serves them from the `web` folder on disk. The GUI follows the ViGPUI Soft Glass UI skill. Release builds minify JS and CSS in dist only, source and dev builds stay readable. Anti AI slop UI: real controls only, no decorative filler, verify screenshots at full size before claiming the UI looks right.
- Bootstrap 5 and Lucide are vendored into the built extension and web viewer. Vanilla JS only, no jQuery, no WASM. No CDN loads at runtime.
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
