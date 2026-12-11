# ViMirror protocol

ViMirror mirrors one browser tab from a host profile to a viewer profile. Video and control travel peer to peer over WebRTC when the network allows it. The Rust server introduces the two profiles. If peer to peer is blocked and the viewer allows relay fallback, the host sends encoded video chunks and control messages through the server instead. The server relays them without storing them.

## Roles

- Host: the profile sharing its active tab. The host creates a room, approves the viewer, and can stop sharing or disable control at any time.
- Viewer: the profile watching the mirror, or the web viewer page served by the server at `/viewer`. The viewer joins with the room code and sends input only after host approval. The web viewer never captures and never administers the server.
- Server: the core shared library loaded by the one ViMirror GUI app, running inside the GUI process. Both profiles connect to the address shown in ViMirror. It serves the web viewer files from the `web` folder beside the ViMirror program. The web files are never embedded in the binary. Rooms and logs are read directly inside the GUI process, there is no status endpoint and no separate server program. Health answers identify the service as `vimirror`, the server instance, active room count, and connection count so clients can report address, port, restart, and stale-registration mismatches clearly.

## Signaling

Both sides open a WebSocket to the server:

```text
ws://127.0.0.1:8788/ws?room=ABCD-EFGH&role=host&name=PC
ws://127.0.0.1:8788/ws?room=ABCD-EFGH&role=viewer&name=Laptop
```

WebSocket origins are accepted only from the extension, from no origin, or from the same origin as the server itself, which is how the web viewer connects. Other websites cannot open a signaling socket to the server.

Room codes are eight characters from an unambiguous alphabet, shown as `XXXX-XXXX`. A room holds exactly one host and one viewer. A second host or viewer is refused. A viewer can only join a room whose host is present. When the host stops or disconnects, the room is deleted immediately and the viewer is closed with a room-closed message, so no stale room stays waiting. Messages are capped at 64 KiB.

Server messages are JSON:

```json
{"type":"joined","role":"host","room":"ABCD-EFGH","instance":"server-instance-id"}
{"type":"ping"}
{"type":"pong","role":"host","room":"ABCD-EFGH","instance":"server-instance-id","registered":true}
{"type":"peer-joined","role":"viewer","name":"Laptop"}
{"type":"peer-left","role":"viewer"}
{"type":"room-closed","room":"ABCD-EFGH"}
{"type":"signal","data":{}}
{"type":"error","code":"room_full","message":"room is full"}
```

`signal` payloads are relayed verbatim to the other peer. The extension uses them for the viewer request, host approval or rejection, WebRTC offer, answer, and ICE candidates:

```json
{"kind":"join-request","name":"Laptop"}
{"kind":"join-approved"}
{"kind":"join-rejected"}
{"kind":"offer","sdp":"..."}
{"kind":"answer","sdp":"..."}
{"kind":"ice","candidate":{}}
{"kind":"relay-request"}
{"kind":"relay-start","mimeType":"video/webm;codecs=vp8"}
{"kind":"bye"}
```

The host must approve before any offer is sent, so no tab video leaves the host profile without explicit consent for that viewer. Relay fallback starts only after that approval and only when WebRTC cannot connect. Binary WebSocket frames carry relay video chunks, capped at 1 MiB per frame. Text signaling stays capped at 64 KiB.

## Control channel

After WebRTC connects, a data channel named `vimirror-control` carries JSON input and session messages:

```json
{"kind":"input","event":"mousedown","x":0.5,"y":0.5,"button":2,"buttons":2}
{"kind":"input","event":"mouseup","x":0.5,"y":0.5,"button":2,"buttons":0}
{"kind":"input","event":"move","x":0.5,"y":0.5,"buttons":1}
{"kind":"input","event":"wheel","x":0.5,"y":0.5,"deltaX":0,"deltaY":120}
{"kind":"input","event":"key","key":"Enter","code":"Enter","down":true}
{"kind":"clipboard","action":"paste","text":"hello"}
{"kind":"clipboard","action":"copy"}
{"kind":"clipboard","action":"cut"}
{"kind":"clipboard","action":"copy-result","text":"hello"}
{"kind":"quality","preset":"balanced"}
{"kind":"ping","at":123456}
{"kind":"pong","at":123456}
{"kind":"control-state","enabled":true}
```

Coordinates are normalized to the video frame. The shared JS core module validates and maps them to host tab pixels. Pointer down and up carry the button (0 left, 1 middle, 2 right, so right-click opens the host context menu) and move carries the pressed-buttons mask for drags. Clipboard paste inserts text into the focused host element, copy and cut return the host selection to the viewer, capped at 32768 characters. The host extension injects input with the Chrome debugger protocol only while sharing is active and control is enabled, clipboard included.

## Safety rules

- The server binds to `127.0.0.1` by default. Binding elsewhere is an explicit operator choice.
- The server logs connections and room events only, never signal payloads.
- The extension requests the smallest permission set that can capture a tab, show its pages, store settings, and inject approved input.
- Sharing shows a visible indicator on the host tab and in the extension.
- Stopping sharing closes the peer connection, the data channel, the capture stream, and the debugger session.

The host shows Waiting for viewer only after the server confirms registration with `joined`. While sharing, the host sends registration `ping` messages and expects `pong` for the same room and server instance. If the socket drops, the heartbeat times out, or the server instance changes after a restart, the host shows Reconnecting and re-registers the same room code, or shows Error and tells the user to share again when reconnect is disabled. A stored host session without a live host process is stale and is never shown as waiting.

Viewers show Waiting for host approval only after their own `joined` confirmation. An invalid room-code format is reported separately from `room_not_found`, which means the format was valid but no host is registered with that code on that server instance. `room_not_found` and `room_full` are terminal join errors and do not auto-reconnect.
