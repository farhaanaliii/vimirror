<div align="center">

<img src="assets/app-icon.png" alt="ViMirror icon" width="128" height="128">

# ViMirror

Mirror one browser tab to another browser profile or a web viewer page, with approved remote control.

[![CI](https://github.com/farhaanaliii/vimirror/actions/workflows/ci.yml/badge.svg)](https://github.com/farhaanaliii/vimirror/actions/workflows/ci.yml)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/rust-stable-orange.svg)](https://www.rust-lang.org/)
[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-green.svg)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)

</div>

ViMirror shares a single browser tab from a host profile to a viewer profile. Video and control travel peer to peer over WebRTC when the network allows it. A small Rust server app introduces the two profiles to each other. If peer to peer is blocked, ViMirror can relay encoded video through that server instead, and the setting can turn that fallback off.

The host approves every viewer before any video is sent, can disable control at any time, and can stop sharing instantly. It works between two profiles on one PC, or across machines when the server runs on a VPS behind a TLS reverse proxy.

## Features

- Mirror one tab, not the whole desktop or browser window.
- Web viewer page served by the server at `/viewer`, so a plain browser tab can watch and control without the extension. The host still needs the extension to capture.
- Host approval before a viewer receives any video.
- Optional remote control: left, middle, and right clicks, drag, wheel, keyboard, and clipboard copy, cut, and paste from the viewer.
- Visible sharing indicator on the host tab and in the extension.
- Short room codes in the form `XXXX-XXXX`, one host and one viewer per room.
- Peer to peer WebRTC video and control, with a Rust WebSocket signaling server and an optional server relay fallback for blocked networks.
- Shared vanilla JS core module for room codes, input validation, and coordinate mapping.
- No accounts, no cloud service, and no CDN loads at runtime. Bootstrap and Lucide are vendored into the built extension.

## Architecture

| Part | Location | Role |
| --- | --- | --- |
| Extension | `extension/` | Manifest V3 extension for host and viewer profiles. Captures the host tab, shows the mirror, and injects approved input. |
| Shared core | `extension/scripts/core.js` | Vanilla JS module shared by the extension and web viewer. Room codes, quality presets, coordinate mapping, reconnect backoff, server URL validation, display name cleanup. |
| Manager | `crates/vimirror-manager/` | GPUI soft glass app that starts and stops the server, shows status, rooms, and logs, opens the web viewer, and extracts the extension zip for browser install. |
| Server | `crates/vimirror-server/` | Rust signaling server with no window. Pairs one host with one viewer per room, relays WebRTC signaling messages, and serves the web viewer files from the `web` folder beside it. |
| Web viewer | `web/` | Bootstrap and Lucide viewer page in vanilla JS with the shared core module. Built into `dist/web` and served by the server at `/viewer`. View and control only, never server administration. |

The full wire format, roles, and safety rules are documented in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Install

You need the extension in both browser profiles and the server running somewhere both profiles can reach.

### Server

On Windows, download the ViMirror installer from the [releases page](https://github.com/farhaanaliii/vimirror/releases) and run it. It installs ViMirror Manager, the server, the web viewer files, and the extension zip in a `data` folder. On Linux, unpack the tarball or install the deb, then open ViMirror Manager:

```sh
./vimirror-manager
```

The manager window shows status, start and stop controls, active rooms, logs, and bind and port settings. The server starts with the manager. Keep the `web` folder and the `data` folder beside the binaries. Use Extract extension in the manager to unpack the browser extension into a folder you choose, then load that folder from your browser extensions page.

By default the server binds to `127.0.0.1:8788`, which is the right choice when both profiles are on the same PC. Binding to another address is an explicit choice in the app settings. For remote use, run the server on a VPS behind a TLS reverse proxy and point the extension at the `wss://` address. Keep the `web` folder beside the server binary there too:

```sh
./vimirror-server --headless --bind 127.0.0.1 --port 8788
```

To build the manager and server from source instead:

```sh
cargo build --release -p vimirror-manager -p vimirror-server
```

### Extension

Download `vimirror-extension-<version>.zip` from the releases page and unzip it, or build it from source as described under [Build and test](#build-and-test). Then, in each browser profile:

1. Open `chrome://extensions`.
2. Turn on Developer mode.
3. Choose "Load unpacked" and select the unzipped folder, or `dist/extension` for a source build.

ViMirror targets Chromium based browsers with Manifest V3 support.

## Usage

### Host

1. Open ViMirror Manager. The server starts with it.
2. Open the tab you want to share and open ViMirror in that profile.
3. Start sharing. ViMirror shows a room code such as `ABCD-EFGH`.
4. When the viewer asks to join, approve or reject the request. No video is sent before you approve.
5. Use the control toggle to allow or block viewer input, and stop sharing at any time. Stopping closes the peer connection, the control channel, the capture stream, and the debugger session.

### Viewer

1. Open ViMirror in the viewer profile.
2. Enter the room code from the host and join.
3. Wait for the host to approve. The mirrored tab then appears in the viewer.
4. If the host enabled control, clicks including right-click, drag, wheel, keyboard, and clipboard input in the viewer are sent to the host tab.

### Web viewer

Open `http://127.0.0.1:8788/viewer` in any browser, or the `https://` address of your remote server with `/viewer` at the end. Enter the room code and join. A room link also works: `/viewer?room=ABCD-EFGH&autojoin=1`. The host approves the web viewer by name before any video is sent, exactly like an extension viewer. The web viewer cannot capture or administer the server. The mirror fills the page with slim overlay controls that collapse away, plus fullscreen. Inside the mirror, right-click, drag, scroll, and typing go to the host tab. Ctrl+V pastes your clipboard to the host and Ctrl+C copies the host selection back, where browser clipboard permissions allow it, with a clipboard box as the manual fallback.

## Settings

The extension settings page owns the values saved in each profile:

- **Server URL**: the signaling server address, for example `ws://127.0.0.1:8788` on one PC or a `wss://` address for a remote server. There is no silent fallback address. If the saved server is unreachable, joining fails and says so.
- **Display name**: the name shown to the other profile when a viewer asks to join.
- **Quality**: the video quality preset requested for the mirror.
- **Control**: whether the host accepts viewer input. The host can change this during a session.

## Safety and privacy

- The host must approve a viewer before any offer is sent, so no tab video leaves the host profile without explicit consent for that viewer.
- Video and control travel peer to peer over WebRTC when possible. Relay fallback sends encoded video and control through the server without storing them. Use wss:// for a remote server so relay traffic is encrypted in transit.
- The server binds to `127.0.0.1` by default and shows connection and room events in its app log, never signal payloads.
- Rooms hold exactly one host and one viewer. A second host or viewer is refused, rooms expire after ten minutes without a peer, and signaling messages are capped at 64 KiB.
- The extension requests the smallest permission set that can capture a tab, show its pages, store settings, and inject approved input. Input is injected only while sharing is active and control is enabled.
- Sharing shows a visible indicator, and stopping sharing tears the session down completely.

Remote control means the viewer can act inside the shared tab as the host. Only approve viewers you trust, and disable control when you only want them to watch.

## Build and test

Prerequisites: a stable Rust toolchain and Node.js 18 or newer.

```sh
node scripts/build.mjs
node scripts/package.mjs
```

`scripts/build.mjs` checks the vendored files, validates the manifest, copies `extension/` to `dist/extension` and builds the web viewer into `dist/web` with the same vendored Bootstrap and Lucide plus the shared protocol and core scripts. Source and dev builds stay readable. `node scripts/build.mjs --release` is what the release workflow runs: esbuild bundles and minifies the extension and web viewer JS, with shortened names, and minifies the CSS, in dist only. `scripts/package.mjs` zips `dist/extension` into `dist/vimirror-extension.zip` using only the Node.js standard library. The Windows installer is `installer/vimirror.iss`, built with Inno Setup in the release workflow. `scripts/package-linux.sh <tag>` builds the Linux tarball and deb.

Run the Rust checks the same way CI does:

On Linux the manager app also needs the GPUI system libraries: `libfontconfig-dev`, `libvulkan-dev`, `libwayland-dev`, `libx11-xcb-dev`, `libxkbcommon-x11-dev`, and `libxkbcommon-dev`.

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test -p vimirror-server
node --test tests/protocol.test.mjs tests/core.test.mjs
```

## Release

Pushing a `v*` tag, or running the Release workflow manually with a tag, builds and publishes:

- `vimirror-setup-<version>.exe`, the Windows installer with ViMirror Manager, the server, the web viewer files, and the extension zip in a `data` folder.
- `vimirror-extension-<tag>.zip`, the packaged extension.
- `vimirror-<tag>-linux-x64.tar.gz` and `vimirror-<tag>-linux-x64.deb`, the Linux manager, server, web viewer files, and extension zip.

CI runs on Ubuntu and Windows for every push to `main` and every pull request: format, clippy, and Rust tests, Node protocol and core tests, and a full minified release build and package of the extension and web viewer.

## License

ViMirror is free software under the [GNU General Public License v3.0](LICENSE).

Copyright (C) 2026 Farhan Ali
