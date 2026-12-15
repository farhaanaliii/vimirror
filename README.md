<div align="center">

<img src="assets/app-icon.png" alt="ViMirror icon" width="128" height="128">

# ViMirror

Mirror one browser tab to another browser profile or a web viewer page, with approved remote control.

[![CI](https://github.com/farhaanaliii/vimirror/actions/workflows/ci.yml/badge.svg)](https://github.com/farhaanaliii/vimirror/actions/workflows/ci.yml)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/rust-stable-orange.svg)](https://www.rust-lang.org/)
[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-green.svg)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)

</div>

## Why ViMirror exists

ViMirror was built for a specific problem. One Meta Muse AI agent, working in one browser profile, needed to talk and interact with another Muse in another browser profile, or with that other profile normally, when the user instructed it and the host approved. Tailscale could connect the machines, but it could not mirror one approved tab between profiles or pass clicks and typing into it. Normal screen sharing was also the wrong shape, because the need was one tab between two profiles, not a whole desktop call. So ViMirror shares exactly that one tab, with host approval and optional control.

ViMirror shares a single browser tab from a host profile to an extension viewer profile or a plain web viewer tab. Video and control travel peer to peer over WebRTC when the network allows it. The one ViMirror GUI app loads its own core DLL, which contains the signaling server, and introduces the two profiles to each other. If peer to peer is blocked, ViMirror can relay encoded video through that internal server instead, and the setting can turn that fallback off.

The host approves every viewer before any video is sent, can disable control at any time, and can stop sharing instantly. It works between two profiles on one PC, or across machines when ViMirror is set to listen on the local network.

## Features

- Mirror one tab, not the whole desktop or browser window. Tab audio sharing is optional and off by default.
- Web viewer page served by ViMirror at `/viewer`, so a plain browser tab can watch and control without the extension. The host still needs the extension to capture.
- Host approval before a viewer receives any video.
- Optional remote control: left, middle, and right clicks, drag, wheel, keyboard, and clipboard copy, cut, and paste from the viewer.
- Visible sharing indicator on the host tab and in the extension, with host controls in the popup and side panel and a browser notification when a viewer asks to join.
- Automatic reconnect for host and viewer, live bitrate, frame rate, resolution, round trip, and transferred stats.
- Short room codes in the form `XXXX-XXXX`, one host and one viewer per room.
- Peer to peer WebRTC video and control, with the signaling server built into the ViMirror GUI app and an optional relay fallback for blocked networks.
- Shared vanilla JS core module for room codes, input validation, and coordinate mapping.
- No accounts, no cloud service, and no CDN loads at runtime. Bootstrap and Lucide are vendored into the built extension.

## Architecture

| Part | Location | Role |
| --- | --- | --- |
| Extension | `extension/` | Manifest V3 extension for host and viewer profiles. Captures the host tab, shows the mirror, and injects approved input. |
| Shared core | `extension/scripts/core.js` | Vanilla JS module shared by the extension and web viewer. Room codes, quality presets, coordinate mapping, reconnect backoff, server URL validation, display name cleanup. |
| ViMirror app | `crates/vimirror/` | The one GPUI soft glass program. It loads the core DLL, shows status, rooms, and logs, opens the web viewer, and extracts the extension zip for browser install. |
| Core library | `crates/vimirror-core/` | ViMirror own shared library, `vimirror_core.dll` on Windows and `libvimirror_core.so` on Linux, with a small C ABI in `include/vimirror_core.h`. It runs the signaling server inside the GUI process and pairs one host with one viewer per room. |
| Web viewer | `web/` | Bootstrap and Lucide viewer page in vanilla JS with the shared core module. Built into `dist/web` and served by ViMirror at `/viewer`. View and control only, never app administration. |

The full wire format, roles, and safety rules are documented in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Install

The host profile needs the extension to capture a tab. The viewer can use the extension in another profile, or just open the web viewer page with no extension. The ViMirror app must be open somewhere both sides can reach: the same PC by default, or a trusted local network address you choose.

### ViMirror app

On Windows, download the ViMirror installer from the [releases page](https://github.com/farhaanaliii/vimirror/releases) and run it. It installs one program, ViMirror, with its `vimirror_core.dll` beside it, plus the web viewer files and the extension zip in a `data` folder. There is no separate server program to install or run. On Linux, unpack the tarball or install the deb, then open ViMirror:

```sh
./vimirror
```

The ViMirror window shows status, start and stop controls, active rooms, logs, and bind and port settings. Its core DLL server starts with the app. Every launch writes one session log file, overwritten each time ViMirror starts: `%LOCALAPPDATA%\ViMirror\vimirror.log` on Windows, `~/.local/state/vimirror/vimirror.log` on Linux, and `~/Library/Logs/ViMirror/vimirror.log` on macOS. Manager and server events, panics, and crashes land in that file, and the Open log button in the Logs panel opens it. Keep `vimirror_core.dll`, the `web` folder, and the `data` folder beside the ViMirror program. Use Extract extension in ViMirror to unpack the browser extension into a folder you choose, then load that folder from your browser extensions page.

By default ViMirror listens on `127.0.0.1:8788`, which is the right choice when both profiles are on the same PC. Bind address and port are customizable in the ViMirror window: This PC, Network, a custom IP bind address, and any port from 1 to 65535. Settings are saved per user and restored on the next launch. Changing them while ViMirror is running shows a clear mismatch notice until you press Restart. Copy the exact server URL shown in ViMirror into the extension settings. To reach it from another machine, choose Network or a custom bind address and point the extension at that machine address. Only do that on a network you trust.

To build ViMirror from source instead:

```sh
cargo build --release -p vimirror -p vimirror-core
```

### Extension

Download `vimirror-extension-<version>.zip` from the releases page and unzip it, or build it from source as described under [Build and test](#build-and-test). Then, in the host profile, and in the viewer profile only if it will use the extension instead of the web viewer:

1. Open `chrome://extensions`.
2. Turn on Developer mode.
3. Choose "Load unpacked" and select the unzipped folder, or `dist/extension` for a source build.

ViMirror targets Chromium based browsers with Manifest V3 support.

## Usage

### Host

1. Open ViMirror. Its core DLL server starts with it.
2. Open the tab you want to share and open the ViMirror extension popup or side panel in that profile.
3. Start sharing from the extension. Keep the panel open until it says Waiting for viewer, so the room is registered before you give out the code. ViMirror shows a room code such as `ABCD-EFGH`.
4. When the viewer asks to join, approve or reject the request. No video is sent before you approve.
5. Use the control toggle to allow or block viewer input, and stop sharing at any time. Stopping closes the peer connection, the control channel, the capture stream, and the debugger session.

### Viewer

1. Open the ViMirror extension in the viewer profile, or use the web viewer below.
2. Enter the room code from the host and join.
3. Wait for the host to approve. The mirrored tab then appears in the viewer.
4. If the host enabled control, clicks including right-click, drag, wheel, keyboard, and clipboard input in the viewer are sent to the host tab.

### Web viewer

Open `http://127.0.0.1:8788/viewer` in any browser, or the address of the machine running ViMirror with `/viewer` at the end. Enter the room code and join. A room link also works: `/viewer?room=ABCD-EFGH&autojoin=1`. The host approves the web viewer by name before any video is sent, exactly like an extension viewer. The web viewer cannot capture or administer ViMirror. The mirror fills the page with slim overlay controls that collapse away, plus fullscreen. Inside the mirror, right-click, drag, scroll, and typing go to the host tab. Ctrl+V pastes your clipboard to the host and Ctrl+C copies the host selection back, where browser clipboard permissions allow it, with a clipboard box as the manual fallback.

## Settings

The extension settings page owns the values saved in each profile:

- **Server URL**: the exact address shown in ViMirror, for example `ws://127.0.0.1:8788` on one PC or `ws://192.168.1.20:9001` for a custom bind and port. It is saved in the extension profile. There is no silent fallback address. Saving, testing, hosting, and joining check the ViMirror health identity first, so a wrong bind address, wrong port, or a different program answering there gives a clear mismatch error.
- **Display name**: the name shown to the other profile when a viewer asks to join.
- **Quality**: the video quality preset requested for the mirror.
- **Control**: whether the host accepts viewer input by default. The host can change this during a session.
- **Share tab audio**: send the shared tab audio with the video. Off by default.
- **Reconnect automatically**: retry the server connection and re-register the same room after a drop.
- **Auto-approve same viewer reconnecting**: let the same named viewer back in without a new approval prompt if they reconnect within two minutes. Turn it off if display names are not trusted.
- **Relay fallback**: relay encoded video and control through ViMirror if peer to peer WebRTC cannot connect.
- **ICE servers**: optional comma separated STUN or TURN URLs for WebRTC. Empty means no ICE servers are configured.

## Safety and privacy

- The host must approve a viewer before any offer is sent, so no tab video leaves the host profile without explicit consent for that viewer. The one exception is the optional auto-approve reconnect setting for the same named viewer within two minutes.
- Video and control travel peer to peer over WebRTC when possible. Relay fallback sends encoded video and control through ViMirror without storing them.
- ViMirror binds to `127.0.0.1` by default and shows connection and room events in its app log, never signal payloads.
- Rooms hold exactly one host and one viewer. A second host or viewer is refused, a viewer can only join a room whose host is present, the room is deleted immediately when the host stops, and signaling messages are capped at 64 KiB.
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

On Linux the ViMirror GUI also needs the GPUI system libraries: `libfontconfig-dev`, `libvulkan-dev`, `libwayland-dev`, `libx11-xcb-dev`, `libxkbcommon-x11-dev`, and `libxkbcommon-dev`.

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test -p vimirror-core
cargo test -p vimirror --bin vimirror
node --test tests/protocol.test.mjs tests/core.test.mjs tests/approval-ux.test.mjs
```

## Release

CI and release triggers:

- CI runs on Ubuntu and Windows for every push to `main`, every pull request, and when the CI workflow is run manually. It checks format and clippy, runs the core library and GUI settings tests and Node protocol and core tests, and builds and packages the minified extension and web viewer.
- Release builds run when a `v*` tag is pushed, for example `v0.1.0`, or when the Release workflow is run manually with a `v*` tag. A normal push to `main` does not publish a release.

A release publishes:

- `vimirror-setup-<version>.exe`, the Windows installer with the one ViMirror GUI program, its `vimirror_core.dll`, the web viewer files, and the extension zip in a `data` folder.
- `vimirror-extension-<tag>.zip`, the packaged extension.
- `vimirror-<tag>-linux-x64.tar.gz` and `vimirror-<tag>-linux-x64.deb`, with the one ViMirror GUI program, its `libvimirror_core.so`, the web viewer files, and the extension zip.

## License

ViMirror is free software under the [GNU General Public License v3.0](LICENSE).

Copyright (C) 2026 Farhan Ali
