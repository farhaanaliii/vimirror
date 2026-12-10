import { contentRect, formatBitrate, modifierMask, normalizedPoint, signalingUrl } from "./protocol.js";
import { clipboardText, normalizeRoomCode, reconnectDelayMs, sanitizeDisplayName, validateRoomCode, validateServerUrl, wheelDelta } from "./core.js";

const el = id => document.getElementById(id);
let viewer = { socket: null, peer: null, channel: null, room: "", status: "idle", reconnectAttempt: 0, reconnectTimer: null, statsTimer: null, lastBytes: 0, lastStatsAt: 0, pingTimer: null };
window.__vimirrorViewer = viewer;
let relay = { active: false, mediaSource: null, sourceBuffer: null, queue: [], bytes: 0, objectUrl: "" };

let noticeTimer = null;

function showError(error) {
  el("error").classList.remove("d-none"); el("error").textContent = error;
}

function showNotice(text) {
  el("notice").classList.remove("d-none");
  el("notice").textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => el("notice").classList.add("d-none"), 4000);
}

function clearError() {
  el("error").classList.add("d-none"); el("error").textContent = "";
}

function statusLabel(status) {
  const labels = { idle: "Idle", joining: "Joining", "waiting-approval": "Waiting for host approval", connecting: "Connecting", live: "Live", reconnecting: "Reconnecting", error: "Error" };
  return labels[status] ? labels[status] : status;
}

function defaultServerUrl() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}`;
}

function settings() {
  return {
    serverUrl: el("server-url").value.trim(),
    displayName: el("display-name").value.trim(),
    quality: el("viewer-quality").value,
    iceServers: el("ice-servers").value.trim(),
    autoReconnect: el("auto-reconnect").checked,
    allowRelayFallback: el("allow-relay-fallback").checked
  };
}

function saveSettings() {
  localStorage.setItem("vimirror-web-viewer", JSON.stringify(settings()));
}

function loadSettings() {
  const stored = localStorage.getItem("vimirror-web-viewer");
  const saved = stored ? JSON.parse(stored) : {};
  el("server-url").value = saved.serverUrl ? saved.serverUrl : defaultServerUrl();
  el("display-name").value = saved.displayName ? saved.displayName : "Web viewer";
  el("viewer-quality").value = saved.quality ? saved.quality : "balanced";
  el("ice-servers").value = saved.iceServers ? saved.iceServers : "";
  el("auto-reconnect").checked = saved.autoReconnect !== false;
  el("allow-relay-fallback").checked = saved.allowRelayFallback !== false;
}

function iceServers() {
  const value = settings().iceServers;

  if (!value) {
    return [];
  }

  return value.split(",").map(url => ({ urls: url.trim() })).filter(server => server.urls);
}

async function handleClipboardResult(message) {
  if (message.action === "paste-result") {
    showNotice("Pasted to host.");
    return;
  }

  if (message.action !== "copy-result") {
    return;
  }

  el("clipboard-text").value = message.text;

  if (!message.text) {
    showNotice("Host selection is empty. Select text in the mirror first.");
    return;
  }

  try {
    await navigator.clipboard.writeText(message.text);
    showNotice("Host selection copied to your clipboard.");
  } catch {
    el("clipboard-panel").classList.remove("d-none");
    showNotice("Browser blocked clipboard write. Copy the text from the clipboard box.");
  }
}

function sendSignal(data) {
  if (viewer.socket && viewer.socket.readyState === WebSocket.OPEN) {
    viewer.socket.send(JSON.stringify({ type: "signal", data }));
  }
}

function setViewerStatus(status, emptyText) {
  viewer.status = status;
  el("status-text").textContent = statusLabel(status);
  el("status-pill").className = `status-pill status-${status}`;

  if (emptyText) {
    el("viewer-empty-text").textContent = emptyText;
  }

  el("join").classList.toggle("d-none", status !== "idle");
  el("leave").classList.toggle("d-none", status === "idle");
  el("reconnect").classList.toggle("d-none", status !== "error");
  el("join-panel").classList.toggle("d-none", status !== "idle" && status !== "error");
}

function closeViewerPeer() {
  clearInterval(viewer.statsTimer);
  clearInterval(viewer.pingTimer);

  if (viewer.channel) {
    viewer.channel.close();
    viewer.channel = null;
  }

  if (viewer.peer) {
    viewer.peer.close();
    viewer.peer = null;
  }

  const video = el("viewer-video");
  video.srcObject = null;
  video.removeAttribute("src");
  relay.active = false;
  relay.sourceBuffer = null;
  relay.queue = [];

  if (relay.objectUrl) {
    URL.revokeObjectURL(relay.objectUrl);
    relay.objectUrl = "";
  }

  relay.mediaSource = null;
  el("viewer-stage").classList.remove("has-video");
}

function leaveViewer() {
  clearTimeout(viewer.reconnectTimer);
  sendSignal({ kind: "bye" });
  closeViewerPeer();

  if (viewer.socket) {
    viewer.socket.close();
    viewer.socket = null;
  }

  viewer.room = "";
  setViewerStatus("idle", "Enter a room code to watch a mirrored tab.");
}

function startViewerStats() {
  clearInterval(viewer.statsTimer);
  viewer.lastBytes = 0;
  viewer.lastStatsAt = Date.now();

  viewer.statsTimer = setInterval(async () => {
    const video = el("viewer-video");
    let bytes = relay.bytes;
    let fps = 0;
    let rtt = 0;

    if (viewer.peer && !relay.active) {
      const stats = await viewer.peer.getStats();
      stats.forEach(report => {
        if (report.type === "inbound-rtp" && report.kind === "video") {
          bytes = report.bytesReceived;
          fps = report.framesPerSecond ? report.framesPerSecond : 0;
        }

        if (report.type === "candidate-pair" && report.state === "succeeded" && report.currentRoundTripTime) {
          rtt = Math.round(report.currentRoundTripTime * 1000);
        }
      });
    }

    const now = Date.now();
    const bitrate = viewer.lastBytes && now > viewer.lastStatsAt ? (bytes - viewer.lastBytes) * 8 * 1000 / (now - viewer.lastStatsAt) : 0;
    viewer.lastBytes = bytes;
    viewer.lastStatsAt = now;
    const parts = [];

    if (video.videoWidth) {
      parts.push(`${video.videoWidth}x${video.videoHeight}`);
    }

    if (fps) {
      parts.push(`${Math.round(fps)} fps`);
    }

    if (bitrate) {
      parts.push(formatBitrate(bitrate));
    }

    if (rtt) {
      parts.push(`${rtt} ms`);
    }

    if (relay.active) {
      parts.push("server relay");
    }

    el("stats").textContent = parts.join(" - ");
  }, 2000);
}

function appendRelayChunk(chunk) {
  relay.bytes += chunk.byteLength;
  relay.queue.push(chunk);
  pumpRelayQueue();
}

function pumpRelayQueue() {
  if (!relay.sourceBuffer || relay.sourceBuffer.updating || relay.queue.length === 0) {
    return;
  }

  try {
    relay.sourceBuffer.appendBuffer(relay.queue.shift());
  } catch (error) {
    showError(`Relay playback failed: ${error.message}`);
  }
}

function startRelayPlayback(mimeType) {
  closeViewerPeer();
  relay.active = true;
  relay.bytes = 0;
  relay.mediaSource = new MediaSource();
  relay.objectUrl = URL.createObjectURL(relay.mediaSource);
  const video = el("viewer-video");
  video.src = relay.objectUrl;
  relay.mediaSource.addEventListener("sourceopen", () => {
    relay.sourceBuffer = relay.mediaSource.addSourceBuffer(mimeType);
    relay.sourceBuffer.mode = "sequence";
    relay.sourceBuffer.addEventListener("updateend", pumpRelayQueue);
    pumpRelayQueue();
  }, { once: true });
  el("viewer-stage").classList.add("has-video");
  setViewerStatus("live");
  video.play().catch(() => {});
  startViewerStats();
}

async function handleOffer(sdp) {
  closeViewerPeer();
  viewer.peer = new RTCPeerConnection({ iceServers: iceServers() });

  viewer.peer.addEventListener("track", event => {
    const video = el("viewer-video");
    video.srcObject = event.streams[0];
    el("viewer-stage").classList.add("has-video");
    setViewerStatus("live");
    startViewerStats();
  });

  viewer.peer.addEventListener("datachannel", event => {
    viewer.channel = event.channel;
    viewer.channel.addEventListener("message", channelEvent => {
      const message = JSON.parse(channelEvent.data);

      if (message.kind === "control-state") {
        el("control-state").textContent = message.enabled ? "Control allowed" : "View only";
        el("control-state").className = message.enabled ? "badge text-bg-success" : "badge text-bg-secondary";
      } else if (message.kind === "pong") {
        el("latency").textContent = `${Date.now() - message.at} ms control latency`;
      } else if (message.kind === "clipboard") {
        handleClipboardResult(message);
      }
    });

    viewer.channel.addEventListener("open", () => {
      viewer.channel.send(JSON.stringify({ kind: "quality", preset: el("viewer-quality").value }));
      clearInterval(viewer.pingTimer);
      viewer.pingTimer = setInterval(() => {
        if (viewer.channel && viewer.channel.readyState === "open") {
          viewer.channel.send(JSON.stringify({ kind: "ping", at: Date.now() }));
        }
      }, 3000);
    });
  });

  viewer.peer.addEventListener("icecandidate", event => {
    if (event.candidate) {
      sendSignal({ kind: "ice", candidate: event.candidate.toJSON() });
    }
  });

  viewer.peer.addEventListener("connectionstatechange", () => {
    if (viewer.peer && viewer.peer.connectionState === "failed") {
      setViewerStatus("error", "Connection failed. Reconnect or ask the host to share again.");
    }
  });

  await viewer.peer.setRemoteDescription({ type: "offer", sdp });
  const answer = await viewer.peer.createAnswer();
  await viewer.peer.setLocalDescription(answer);
  sendSignal({ kind: "answer", sdp: answer.sdp });
  setTimeout(() => {
    if (viewer.peer && viewer.peer.connectionState !== "connected" && settings().allowRelayFallback && !relay.active) {
      setViewerStatus("connecting", "Peer to peer is blocked, relaying through the server...");
      sendSignal({ kind: "relay-request" });
    }
  }, 8000);
}

async function joinViewer(room) {
  clearError();
  saveSettings();
  const normalized = normalizeRoomCode(room);

  if (!validateRoomCode(normalized)) {
    throw new Error("room code is not valid");
  }

  if (!validateServerUrl(settings().serverUrl)) {
    throw new Error("server URL must start with ws:// or wss:// and include a host");
  }

  const name = sanitizeDisplayName(settings().displayName) || "Web viewer";
  viewer.room = normalized;
  setViewerStatus("joining", "Connecting to the ViMirror server...");
  viewer.socket = new WebSocket(signalingUrl(settings().serverUrl, normalized, "viewer", name));
  viewer.socket.binaryType = "arraybuffer";

  viewer.socket.addEventListener("open", () => {
    viewer.reconnectAttempt = 0;
    setViewerStatus("waiting-approval", "Waiting for the host to approve...");
    sendSignal({ kind: "join-request", name });
  });

  viewer.socket.addEventListener("message", async event => {
    if (event.data instanceof ArrayBuffer) {
      appendRelayChunk(event.data);
      return;
    }

    const message = JSON.parse(event.data);

    if (message.type === "peer-joined") {
      sendSignal({ kind: "join-request", name });
    } else if (message.type === "peer-left") {
      closeViewerPeer();
      setViewerStatus("waiting-approval", "Host left. Waiting for the host to return...");
    } else if (message.type === "error") {
      setViewerStatus("error", message.message);
      showError(message.message);
    } else if (message.type === "signal") {
      const data = message.data;

      if (data.kind === "join-approved") {
        setViewerStatus("connecting", "Approved. Connecting video...");
      } else if (data.kind === "join-rejected") {
        leaveViewer();
        showError("The host rejected the join request.");
      } else if (data.kind === "relay-start") {
        startRelayPlayback(data.mimeType);
      } else if (data.kind === "control-state") {
        el("control-state").textContent = data.enabled ? "Control allowed" : "View only";
        el("control-state").className = data.enabled ? "badge text-bg-success" : "badge text-bg-secondary";
      } else if (data.kind === "pong") {
        el("latency").textContent = `${Date.now() - data.at} ms control latency`;
      } else if (data.kind === "clipboard") {
        await handleClipboardResult(data);
      } else if (data.kind === "offer") {
        await handleOffer(data.sdp);
      } else if (data.kind === "ice" && viewer.peer) {
        await viewer.peer.addIceCandidate(data.candidate);
      } else if (data.kind === "bye") {
        closeViewerPeer();
        setViewerStatus("waiting-approval", "Host stopped sharing.");
      }
    }
  });

  viewer.socket.addEventListener("close", async () => {
    if (!viewer.room || viewer.status === "idle") {
      return;
    }

    if (!settings().autoReconnect) {
      setViewerStatus("error", "Server connection lost.");
      return;
    }

    viewer.reconnectAttempt += 1;
    const delay = reconnectDelayMs(viewer.reconnectAttempt);
    setViewerStatus("reconnecting", `Server connection lost, retrying in ${Math.round(delay / 1000)}s...`);
    viewer.reconnectTimer = setTimeout(() => joinViewer(viewer.room).catch(error => showError(error.message)), delay);
  });
}

function sendToHost(data) {
  if (viewer.channel && viewer.channel.readyState === "open") {
    viewer.channel.send(JSON.stringify(data));
    return true;
  }

  if (relay.active) {
    sendSignal(data);
    return true;
  }

  return false;
}

function sendInput(event) {
  sendToHost({ kind: "input", ...event });
}

function sendClipboard(action, text) {
  if (viewer.status !== "live") {
    showError("Join a live mirror first.");
    return false;
  }

  const sent = sendToHost(text === undefined ? { kind: "clipboard", action } : { kind: "clipboard", action, text: clipboardText(text) });

  if (!sent) {
    showError("Control channel is not connected yet.");
  }

  return sent;
}

async function pasteToHost() {
  try {
    const text = await navigator.clipboard.readText();

    if (!text) {
      showNotice("Your clipboard is empty.");
      return;
    }

    sendClipboard("paste", text);
  } catch {
    el("clipboard-panel").classList.remove("d-none");
    el("clipboard-text").focus();
    showNotice("Browser blocked clipboard read. Paste into the clipboard box, then Send to host.");
  }
}

function pointerPoint(event) {
  const stage = el("viewer-stage");
  const video = el("viewer-video");
  const bounds = stage.getBoundingClientRect();
  const rect = contentRect(bounds.width, bounds.height, video.videoWidth, video.videoHeight);

  return normalizedPoint(event.clientX - bounds.left, event.clientY - bounds.top, rect);
}

el("join").addEventListener("click", async () => {
  try {
    await joinViewer(el("join-code").value);
  } catch (error) {
    showError(error.message);
    setViewerStatus("idle");
  }
});

el("join-code").addEventListener("keydown", event => {
  if (event.key === "Enter") {
    el("join").click();
  }
});

el("leave").addEventListener("click", leaveViewer);

el("reconnect").addEventListener("click", async () => {
  const room = viewer.room;
  leaveViewer();
  await joinViewer(room);
});

el("viewer-quality").addEventListener("change", event => {
  saveSettings();

  if (viewer.channel && viewer.channel.readyState === "open") {
    viewer.channel.send(JSON.stringify({ kind: "quality", preset: event.target.value }));
  } else if (relay.active) {
    sendSignal({ kind: "quality", preset: event.target.value });
  }
});

el("toggle-panel").addEventListener("click", () => {
  el("join-panel").classList.toggle("d-none");
});

el("collapse-controls").addEventListener("click", () => {
  document.body.classList.add("controls-hidden");
  el("show-controls").classList.remove("d-none");
});

el("show-controls").addEventListener("click", () => {
  document.body.classList.remove("controls-hidden");
  el("show-controls").classList.add("d-none");
});

el("toggle-clipboard").addEventListener("click", () => {
  el("clipboard-panel").classList.toggle("d-none");
});

el("close-clipboard").addEventListener("click", () => {
  el("clipboard-panel").classList.add("d-none");
});

el("paste-host").addEventListener("click", pasteToHost);

el("copy-host").addEventListener("click", () => {
  sendClipboard("copy");
});

el("clipboard-send").addEventListener("click", () => {
  const text = el("clipboard-text").value;

  if (!text) {
    showNotice("Clipboard box is empty.");
    return;
  }

  if (sendClipboard("paste", text)) {
    el("clipboard-panel").classList.add("d-none");
    el("viewer-stage").focus();
  }
});

el("clipboard-copy-local").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(el("clipboard-text").value);
    showNotice("Copied to your clipboard.");
  } catch {
    el("clipboard-text").select();
    showNotice("Browser blocked clipboard write. The text is selected, press Ctrl+C.");
  }
});

el("fullscreen").addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await el("app").requestFullscreen();
    }
  } catch (error) {
    showError(`Fullscreen failed: ${error.message}`);
  }
});

document.addEventListener("fullscreenchange", () => {
  const active = Boolean(document.fullscreenElement);
  el("fullscreen").innerHTML = active ? '<i data-lucide="minimize"></i>' : '<i data-lucide="maximize"></i>';
  el("fullscreen").title = active ? "Exit fullscreen" : "Fullscreen";
  document.body.classList.remove("chrome-idle");
  window.lucide.createIcons();
});

let chromeIdleTimer = null;
document.addEventListener("mousemove", () => {
  document.body.classList.remove("chrome-idle");
  clearTimeout(chromeIdleTimer);

  if (document.fullscreenElement) {
    chromeIdleTimer = setTimeout(() => document.body.classList.add("chrome-idle"), 2500);
  }
});

el("mute").addEventListener("click", event => {
  const video = el("viewer-video");
  video.muted = !video.muted;
  event.currentTarget.innerHTML = video.muted ? '<i data-lucide="volume-x"></i>' : '<i data-lucide="volume-2"></i>';
  event.currentTarget.title = video.muted ? "Unmute" : "Mute";
  window.lucide.createIcons();
});

el("snapshot").addEventListener("click", () => {
  const video = el("viewer-video");

  if (!video.videoWidth) {
    showError("No video to snapshot yet.");
    return;
  }

  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  const link = document.createElement("a");
  link.href = canvas.toDataURL("image/png");
  link.download = `vimirror-${Date.now()}.png`;
  link.click();
});

const stage = el("viewer-stage");

stage.addEventListener("contextmenu", event => {
  event.preventDefault();
});

stage.addEventListener("pointerdown", event => {
  if (viewer.status !== "live" || event.button > 2) {
    return;
  }

  event.preventDefault();
  stage.focus();

  try {
    stage.setPointerCapture(event.pointerId);
  } catch {
    // Pointer capture is best effort, input still sends without it.
  }

  const point = pointerPoint(event);

  if (point) {
    sendInput({ event: "mousedown", x: point.x, y: point.y, button: event.button, buttons: event.buttons });
  }
});

stage.addEventListener("pointerup", event => {
  if (viewer.status !== "live" || event.button > 2) {
    return;
  }

  event.preventDefault();
  const point = pointerPoint(event);

  if (point) {
    sendInput({ event: "mouseup", x: point.x, y: point.y, button: event.button, buttons: event.buttons });
  }
});

stage.addEventListener("pointercancel", event => {
  if (viewer.status !== "live") {
    return;
  }

  const point = pointerPoint(event);

  if (point) {
    sendInput({ event: "mouseup", x: point.x, y: point.y, button: 0, buttons: 0 });
  }
});

let pendingMove = null;
let moveFrame = 0;
stage.addEventListener("pointermove", event => {
  if (viewer.status !== "live") {
    return;
  }

  pendingMove = event;

  if (moveFrame) {
    return;
  }

  moveFrame = requestAnimationFrame(() => {
    moveFrame = 0;
    const point = pointerPoint(pendingMove);

    if (point) {
      sendInput({ event: "move", x: point.x, y: point.y, buttons: pendingMove.buttons });
    }
  });
});

stage.addEventListener("wheel", event => {
  if (viewer.status !== "live") {
    return;
  }

  event.preventDefault();
  const point = pointerPoint(event);

  if (point) {
    const pageSize = stage.clientHeight;
    sendInput({ event: "wheel", x: point.x, y: point.y, deltaX: wheelDelta(event.deltaX, event.deltaMode, pageSize), deltaY: wheelDelta(event.deltaY, event.deltaMode, pageSize) });
  }
}, { passive: false });

function clipboardShortcut(event) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) {
    return "";
  }

  const key = event.key.toLowerCase();
  return key === "v" || key === "c" || key === "x" ? key : "";
}

["keydown", "keyup"].forEach(name => stage.addEventListener(name, event => {
  if (viewer.status !== "live") {
    return;
  }

  const shortcut = clipboardShortcut(event);

  if (shortcut) {
    event.preventDefault();

    if (event.type === "keydown" && !event.repeat) {
      if (shortcut === "v") {
        pasteToHost();
      } else {
        sendClipboard(shortcut === "x" ? "cut" : "copy");
      }
    }

    return;
  }

  if (event.key === "Escape" && document.fullscreenElement) {
    return;
  }

  event.preventDefault();
  sendInput({ event: "key", key: event.key, code: event.code, down: event.type === "keydown", modifiers: modifierMask(event) });
}));

async function init() {
  loadSettings();
  setViewerStatus("idle");
  window.lucide.createIcons();
  const params = new URLSearchParams(location.search);

  if (params.has("room")) {
    el("join-code").value = params.get("room");
  }

  if (params.has("name")) {
    el("display-name").value = params.get("name");
  }

  if (params.has("server")) {
    el("server-url").value = params.get("server");
  }

  if (params.get("autojoin") === "1" && params.has("room")) {
    await joinViewer(params.get("room"));
  }
}

init().catch(error => showError(error.message));
