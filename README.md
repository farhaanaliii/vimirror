<div align="center">

<img src="assets/app-icon.png" alt="ViMirror icon" width="128" height="128">

# ViMirror

Mirror one browser tab to another browser profile, with approved remote control.

[![CI](https://github.com/farhaanaliii/vimirror/actions/workflows/ci.yml/badge.svg)](https://github.com/farhaanaliii/vimirror/actions/workflows/ci.yml)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/rust-stable-orange.svg)](https://www.rust-lang.org/)
[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-green.svg)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)

</div>

ViMirror shares a single browser tab from a host profile to a viewer profile. Video and control travel peer to peer over WebRTC when the network allows it. A small Rust server introduces the two profiles to each other. If peer to peer is blocked, ViMirror can relay encoded video through that server instead, and the setting can turn that fallback off.

The host approves every viewer before any video is sent, can disable control at any time, and can stop sharing instantly. It works between two profiles on one PC, or across machines when the server runs on a VPS behind a TLS reverse proxy.

## Features

- Mirror one tab, not the whole desktop or browser window.
- Host approval before a viewer receives any video.
- Optional remote control: clicks, wheel, and keyboard input from the viewer.
- Visible sharing indicator on the host tab and in the extension.
- Short room codes in the form `XXXX-XXXX`, one host and one viewer per room.
- Peer to peer WebRTC video and control, with a Rust WebSocket signaling server and an optional server relay fallback for blocked networks.
- Rust core compiled to WebAssembly for input validation and coordinate mapping.
- No accounts, no cloud service, and no CDN loads at runtime. Bootstrap, Lucide, and jQuery are vendored into the built extension.

## Architecture

| Part | Location | Role |
| --- | --- | --- |
| Extension | `extension/` | Manifest V3 extension for host and viewer profiles. Captures the host tab, shows the mirror, and injects approved input. |
| Core | `crates/vimirror-core/` | Rust library compiled to WebAssembly. Validates control input and maps normalized coordinates to host tab pixels. |
| Server | `crates/vimirror-server/` | Rust signaling server. Pairs one host with one viewer per room and relays WebRTC signaling messages. |

The full wire format, roles, and safety rules are documented in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Install

You need the extension in both browser profiles and the server running somewhere both profiles can reach.

### Server

Download the server archive for your platform from the [releases page](https://github.com/farhaanaliii/vimirror/releases), unpack it, and run the binary:

```sh
./vimirror-server
```

On Windows, run `vimirror-server.exe` instead.

By default the server binds to `127.0.0.1:8788`, which is the right choice when both profiles are on the same PC. Binding to another address is an explicit operator choice. For remote use, run the server on a VPS behind a TLS reverse proxy and point the extension at the `wss://` address.

To build the server from source instead:

```sh
cargo build --release --manifest-path crates/vimirror-server/Cargo.toml
```

### Extension

Download `vimirror-extension-<version>.zip` from the releases page and unzip it, or build it from source as described under [Build and test](#build-and-test). Then, in each browser profile:

1. Open `chrome://extensions`.
2. Turn on Developer mode.
3. Choose "Load unpacked" and select the unzipped folder, or `dist/extension` for a source build.

ViMirror targets Chromium based browsers with Manifest V3 support.

## Usage

### Host

1. Start the server.
2. Open the tab you want to share and open ViMirror in that profile.
3. Start sharing. ViMirror shows a room code such as `ABCD-EFGH`.
4. When the viewer asks to join, approve or reject the request. No video is sent before you approve.
5. Use the control toggle to allow or block viewer input, and stop sharing at any time. Stopping closes the peer connection, the control channel, the capture stream, and the debugger session.

### Viewer

1. Open ViMirror in the viewer profile.
2. Enter the room code from the host and join.
3. Wait for the host to approve. The mirrored tab then appears in the viewer.
4. If the host enabled control, clicks, wheel, and keyboard input in the viewer are sent to the host tab.

## Settings

The extension settings page owns the values saved in each profile:

- **Server URL**: the signaling server address, for example `ws://127.0.0.1:8788` on one PC or a `wss://` address for a remote server. There is no silent fallback address. If the saved server is unreachable, joining fails and says so.
- **Display name**: the name shown to the other profile when a viewer asks to join.
- **Quality**: the video quality preset requested for the mirror.
- **Control**: whether the host accepts viewer input. The host can change this during a session.

## Safety and privacy

- The host must approve a viewer before any offer is sent, so no tab video leaves the host profile without explicit consent for that viewer.
- Video and control travel peer to peer over WebRTC when possible. Relay fallback sends encoded video and control through the server without storing them. Use wss:// for a remote server so relay traffic is encrypted in transit.
- The server binds to `127.0.0.1` by default and logs connections and room events only, never signal payloads.
- Rooms hold exactly one host and one viewer. A second host or viewer is refused, rooms expire after ten minutes without a peer, and signaling messages are capped at 64 KiB.
- The extension requests the smallest permission set that can capture a tab, show its pages, store settings, and inject approved input. Input is injected only while sharing is active and control is enabled.
- Sharing shows a visible indicator, and stopping sharing tears the session down completely.

Remote control means the viewer can act inside the shared tab as the host. Only approve viewers you trust, and disable control when you only want them to watch.

## Build and test

Prerequisites: a stable Rust toolchain with the `wasm32-unknown-unknown` target, [wasm-pack](https://rustwasm.github.io/wasm-pack/), and Node.js 18 or newer.

```sh
rustup target add wasm32-unknown-unknown
node scripts/build.mjs
node scripts/package.mjs
```

`scripts/build.mjs` checks the vendored files, validates the manifest, copies `extension/` to `dist/extension`, and builds the Rust core into `dist/extension/wasm` with wasm-pack. `scripts/package.mjs` zips `dist/extension` into `dist/vimirror-extension.zip` using only the Node.js standard library.

Run the Rust checks the same way CI does:

```sh
cargo fmt --manifest-path crates/vimirror-core/Cargo.toml -- --check
cargo fmt --manifest-path crates/vimirror-server/Cargo.toml -- --check
cargo clippy --manifest-path crates/vimirror-core/Cargo.toml --all-targets -- -D warnings
cargo clippy --manifest-path crates/vimirror-server/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path crates/vimirror-core/Cargo.toml
cargo test --manifest-path crates/vimirror-server/Cargo.toml
```

## Release

Pushing a `v*` tag, or running the Release workflow manually with a tag, builds and publishes:

- `vimirror-extension-<tag>.zip`, the packaged extension.
- `vimirror-server-<tag>-linux-x64.tar.gz`, the Linux server binary with this README and the license.
- `vimirror-server-<tag>-windows-x64.zip`, the Windows server binary with this README and the license.

CI runs on Ubuntu and Windows for every push to `main` and every pull request: format, clippy, and tests for the core and server, a wasm32 check of the core, and a full extension build and package.

## License

ViMirror is free software under the [GNU General Public License v3.0](LICENSE).

Copyright (C) 2026 Farhan Ali
