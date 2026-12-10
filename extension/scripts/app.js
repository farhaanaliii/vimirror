import { DEFAULT_SETTINGS, escapeHtml, loadSession, loadSettings, saveSettings, sendMessage } from "./common.js";
import { normalizeRoomCode, reconnectDelayMs, sanitizeDisplayName, validateRoomCode, validateServerUrl } from "./core.js";
import { contentRect, formatBitrate, formatBytes, modifierMask, normalizedPoint, serverHealthUrl, signalingUrl } from "./protocol.js";

const el = id => document.getElementById(id);
let settings = { ...DEFAULT_SETTINGS };
let session = { role: "idle", status: "idle" };
let viewer = { socket: null, peer: null, channel: null, room: "", status: "idle", reconnectAttempt: 0, reconnectTimer: null, statsTimer: null, lastBytes: 0, lastStatsAt: 0, pingTimer: null };
window.__vimirrorViewer = viewer;
let relay = { active: false, mediaSource: null, sourceBuffer: null, queue: [], bytes: 0, objectUrl: "" };

function showError(error) {
  el("error").classList.remove("d-none"); el("error").textContent = error;
}

function clearError() {
  el("error").classList.add("d-none"); el("error").textContent = "";
}

function showNotice(message) {
  el("notice").classList.remove("d-none"); el("notice").textContent = message;
  setTimeout(() => el("notice").classList.add("d-none"), 3500);
}

function statusLabel(status) {
  const labels = { idle: "Idle", waiting: "Waiting for viewer", "awaiting-approval": "Approval needed", connecting: "Connecting", live: "Live", reconnecting: "Reconnecting", error: "Error", joining: "Joining", "waiting-approval": "Waiting for host approval" };
  return labels[status] ? labels[status] : status;
}

function currentStatus() {
  return viewer.status !== "idle" ? viewer.status : session.status;
}

function renderSession() {
  const status = currentStatus();
  el("status-text").textContent = statusLabel(status);
  el("status-pill").className = `status-pill status-${status}`;
  el("host-room").classList.toggle("d-none", !session.room);
  el("room-code").textContent = session.room ? session.room : "----";
  el("approval-box").classList.toggle("d-none", session.status !== "awaiting-approval");
  el("approval-text").textContent = session.peerName ? `${session.peerName} wants to watch your shared tab.` : "A viewer wants to watch your shared tab.";
  el("stop-host").classList.toggle("d-none", session.role !== "host");
  el("control-toggle").checked = session.controlEnabled !== false;
  el("stat-role").textContent = viewer.status !== "idle" ? "Viewer" : session.role === "host" ? "Host" : "Idle";
  el("stat-state").textContent = statusLabel(status);
  el("stat-peer").textContent = session.peerName ? session.peerName : viewer.room ? `Room ${viewer.room}` : "None";

  if (session.stats) {
    renderStats(session.stats);
  }
}

function renderStats(stats) {
  el("stat-bitrate").textContent = stats.bitrate ? formatBitrate(stats.bitrate) : "-";
  el("stat-fps").textContent = stats.fps ? `${Math.round(stats.fps)} fps` : "-";
  el("stat-resolution").textContent = stats.width ? `${stats.width}x${stats.height}` : "-";
  el("stat-rtt").textContent = stats.rtt ? `${stats.rtt} ms` : "-";
  el("stat-bytes").textContent = stats.bytes ? formatBytes(stats.bytes) : "-";
}

async function renderLog() {
  const stored = await chrome.storage.session.get("log");
  const log = stored.log ? stored.log : [];
  el("log-list").innerHTML = log.slice().reverse().map(entry => `<li>${escapeHtml(new Date(entry.at).toLocaleTimeString())} - ${escapeHtml(entry.message)}</li>`).join("");
}

function fillSettings() {
  el("server-url").value = settings.serverUrl;
  el("display-name").value = settings.displayName;
  el("quality").value = settings.quality;
  el("host-quality").value = settings.quality;
  el("viewer-quality").value = settings.quality;
  el("ice-servers").value = settings.iceServers;
  el("capture-audio").checked = settings.captureAudio;
  el("control-default").checked = settings.controlEnabled;
  el("auto-reconnect").checked = settings.autoReconnect;
  el("auto-approve-reconnect").checked = settings.autoApproveReconnect;
  el("allow-relay-fallback").checked = settings.allowRelayFallback;
}

function readSettings() {
  return {
    serverUrl: el("server-url").value.trim(),
    displayName: el("display-name").value.trim(),
    quality: el("quality").value,
    iceServers: el("ice-servers").value.trim(),
    captureAudio: el("capture-audio").checked,
    controlEnabled: el("control-default").checked,
    autoReconnect: el("auto-reconnect").checked,
    autoApproveReconnect: el("auto-approve-reconnect").checked,
    allowRelayFallback: el("allow-relay-fallback").checked
  };
}

async function requestServerPermission(serverUrl) {
  const url = new URL(serverUrl);

  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
    return;
  }

  const scheme = url.protocol === "wss:" ? "https" : "http";
  const granted = await chrome.permissions.request({ origins: [`${scheme}://${url.hostname}/*`] });

  if (!granted) {
    throw new Error("permission for the remote server was not granted");
  }
}

function iceServers() {
  if (!settings.iceServers.trim()) {
    return [];
  }

  return settings.iceServers.split(",").map(url => ({ urls: url.trim() })).filter(server => server.urls);
}

function sendSignal(data) {
  if (viewer.socket && viewer.socket.readyState === WebSocket.OPEN) {
    viewer.socket.send(JSON.stringify({ type: "signal", data }));
  }
}

function setViewerStatus(status, emptyText) {
  viewer.status = status;

  if (emptyText) {
    el("viewer-empty-text").textContent = emptyText;
  }

  el("join").classList.toggle("d-none", status !== "idle");
  el("leave").classList.toggle("d-none", status === "idle");
  el("reconnect").classList.toggle("d-none", status !== "error");
  renderSession();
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
    if (!viewer.peer) {
      return;
    }

    const stats = await viewer.peer.getStats();
    let bytes = 0;
    let fps = 0;
    let width = 0;
    let height = 0;
    let rtt = 0;

    stats.forEach(report => {
      if (report.type === "inbound-rtp" && report.kind === "video") {
        bytes = report.bytesReceived;
        fps = report.framesPerSecond ? report.framesPerSecond : 0;
        width = report.frameWidth ? report.frameWidth : 0;
        height = report.frameHeight ? report.frameHeight : 0;
      }

      if (report.type === "candidate-pair" && report.state === "succeeded" && report.currentRoundTripTime) {
        rtt = Math.round(report.currentRoundTripTime * 1000);
      }
    });

    const now = Date.now();
    const bitrate = viewer.lastBytes && now > viewer.lastStatsAt ? (bytes - viewer.lastBytes) * 8 * 1000 / (now - viewer.lastStatsAt) : 0;
    viewer.lastBytes = bytes;
    viewer.lastStatsAt = now;
    renderStats({ bitrate, fps, width, height, rtt, bytes });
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
    if (viewer.peer && viewer.peer.connectionState !== "connected" && settings.allowRelayFallback && !relay.active) {
      setViewerStatus("connecting", "Peer to peer is blocked, relaying through the server...");
      sendSignal({ kind: "relay-request" });
    }
  }, 8000);
}

async function joinViewer(room) {
  clearError();
  const normalized = normalizeRoomCode(room);

  if (!validateRoomCode(normalized)) {
    throw new Error("room code is not valid");
  }

  const name = sanitizeDisplayName(settings.displayName);
  viewer.room = normalized;
  setViewerStatus("joining", "Connecting to the ViMirror server...");
  viewer.socket = new WebSocket(signalingUrl(settings.serverUrl, normalized, "viewer", name));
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

    if (!settings.autoReconnect) {
      setViewerStatus("error", "Server connection lost.");
      return;
    }

    viewer.reconnectAttempt += 1;
    const delay = reconnectDelayMs(viewer.reconnectAttempt);
    setViewerStatus("reconnecting", `Server connection lost, retrying in ${Math.round(delay / 1000)}s...`);
    viewer.reconnectTimer = setTimeout(() => joinViewer(viewer.room).catch(error => showError(error.message)), delay);
  });
}

function sendInput(event) {
  if (viewer.channel && viewer.channel.readyState === "open") {
    viewer.channel.send(JSON.stringify({ kind: "input", ...event }));
  } else if (relay.active) {
    sendSignal({ kind: "input", ...event });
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

el("approve").addEventListener("click", async () => {
  await sendMessage({ type: "approve-viewer" });
});

el("reject").addEventListener("click", async () => {
  await sendMessage({ type: "reject-viewer" });
});

el("stop-host").addEventListener("click", async () => {
  const response = await sendMessage({ type: "stop-host" });
  session = response.session;
  renderSession();
});

el("copy-room").addEventListener("click", async () => {
  await navigator.clipboard.writeText(session.room);
  showNotice("Room code copied.");
});

el("control-toggle").addEventListener("change", async event => {
  await sendMessage({ type: "set-control", enabled: event.target.checked });
});

el("host-quality").addEventListener("change", async event => {
  await sendMessage({ type: "set-quality", quality: event.target.value });
});

el("viewer-quality").addEventListener("change", event => {
  if (viewer.channel && viewer.channel.readyState === "open") {
    viewer.channel.send(JSON.stringify({ kind: "quality", preset: event.target.value }));
  } else if (relay.active) {
    sendSignal({ kind: "quality", preset: event.target.value });
  }
});

el("fullscreen").addEventListener("click", async () => {
  await el("viewer-stage").requestFullscreen();
});

el("mute").addEventListener("click", event => {
  const video = el("viewer-video");
  video.muted = !video.muted;
  event.currentTarget.innerHTML = (video.muted ? '<i data-lucide="volume-x"></i> Unmute' : '<i data-lucide="volume-2"></i> Mute');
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

["click", "dblclick", "contextmenu"].forEach(name => el("viewer-stage").addEventListener(name, event => {
  if (viewer.status !== "live") {
    return;
  }

  event.preventDefault();
  el("viewer-stage").focus();
  const point = pointerPoint(event);

  if (point) {
    sendInput({ event: event.type === "dblclick" ? "dblclick" : "click", x: point.x, y: point.y, button: event.button });
  }
}));

let lastMoveAt = 0;
el("viewer-stage").addEventListener("mousemove", event => {
  const now = Date.now();

  if (viewer.status !== "live" || now - lastMoveAt < 50) {
    return;
  }

  lastMoveAt = now;
  const point = pointerPoint(event);

  if (point) {
    sendInput({ event: "move", x: point.x, y: point.y });
  }
});

el("viewer-stage").addEventListener("wheel", event => {
  if (viewer.status !== "live") {
    return;
  }

  event.preventDefault();
  const point = pointerPoint(event);

  if (point) {
    sendInput({ event: "wheel", x: point.x, y: point.y, deltaX: event.deltaX, deltaY: event.deltaY });
  }
});

["keydown", "keyup"].forEach(name => el("viewer-stage").addEventListener(name, event => {
  if (viewer.status !== "live") {
    return;
  }

  event.preventDefault();
  sendInput({ event: "key", key: event.key, code: event.code, down: event.type === "keydown", modifiers: modifierMask(event) });
}));

el("settings-form").addEventListener("submit", async event => {
  event.preventDefault();
  clearError();

  try {
    const next = readSettings();
  
    if (!validateServerUrl(next.serverUrl)) {
      throw new Error("server URL must start with ws:// or wss:// and include a host");
    }

    next.displayName = sanitizeDisplayName(next.displayName);
    await requestServerPermission(next.serverUrl);
    settings = await saveSettings(next);
    fillSettings();
    showNotice("Settings saved.");
  } catch (error) {
    showError(error.message);
  }
});

el("test-server").addEventListener("click", async () => {
  clearError();

  try {
    const next = readSettings();
    await requestServerPermission(next.serverUrl);
    const response = await fetch(serverHealthUrl(next.serverUrl));

    if (!response.ok) {
      throw new Error(`server answered HTTP ${response.status}`);
    }

    showNotice("Server is reachable.");
  } catch (error) {
    showError(`Server test failed: ${error.message}`);
  }
});

el("reset-settings").addEventListener("click", async () => {
  settings = await saveSettings({ ...DEFAULT_SETTINGS });
  fillSettings();
  showNotice("Settings reset.");
});

el("copy-diagnostics").addEventListener("click", async () => {
  const diagnostics = { version: chrome.runtime.getManifest().version, settings: { ...settings, iceServers: settings.iceServers ? "configured" : "" }, session, viewerStatus: viewer.status, userAgent: navigator.userAgent };
  await navigator.clipboard.writeText(JSON.stringify(diagnostics, null, 2));
  showNotice("Diagnostics copied.");
});

chrome.storage.session.onChanged.addListener(async changes => {
  if (changes.session) {
    session = changes.session.newValue;
    renderSession();
  }

  if (changes.log) {
    await renderLog();
  }
});

async function init() {
  settings = await loadSettings();
  session = await loadSession();
  fillSettings();
  renderSession();
  await renderLog();
  window.lucide.createIcons();

  const params = new URLSearchParams(location.search);

  if (params.has("room")) {
    el("join-code").value = params.get("room");
  }
}

init().catch(error => showError(error.message));
