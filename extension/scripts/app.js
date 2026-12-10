import { DEFAULT_SETTINGS, escapeHtml, loadSession, loadSettings, loadWasm, saveSettings, sendMessage } from "./common.js";
import { contentRect, formatBitrate, formatBytes, modifierMask, normalizedPoint, serverHealthUrl, signalingUrl } from "./protocol.js";

const $ = window.jQuery;
let settings = { ...DEFAULT_SETTINGS };
let session = { role: "idle", status: "idle" };
let viewer = { socket: null, peer: null, channel: null, room: "", status: "idle", reconnectAttempt: 0, reconnectTimer: null, statsTimer: null, lastBytes: 0, lastStatsAt: 0, pingTimer: null };
window.__vimirrorViewer = viewer;
let relay = { active: false, mediaSource: null, sourceBuffer: null, queue: [], bytes: 0, objectUrl: "" };

function showError(error) {
  $("#error").removeClass("d-none").text(error);
}

function clearError() {
  $("#error").addClass("d-none").text("");
}

function showNotice(message) {
  $("#notice").removeClass("d-none").text(message);
  setTimeout(() => $("#notice").addClass("d-none"), 3500);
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
  $("#status-text").text(statusLabel(status));
  $("#status-pill").attr("class", `status-pill status-${status}`);
  $("#host-room").toggleClass("d-none", !session.room);
  $("#room-code").text(session.room ? session.room : "----");
  $("#approval-box").toggleClass("d-none", session.status !== "awaiting-approval");
  $("#approval-text").text(session.peerName ? `${session.peerName} wants to watch your shared tab.` : "A viewer wants to watch your shared tab.");
  $("#stop-host").toggleClass("d-none", session.role !== "host");
  $("#control-toggle").prop("checked", session.controlEnabled !== false);
  $("#stat-role").text(viewer.status !== "idle" ? "Viewer" : session.role === "host" ? "Host" : "Idle");
  $("#stat-state").text(statusLabel(status));
  $("#stat-peer").text(session.peerName ? session.peerName : viewer.room ? `Room ${viewer.room}` : "None");

  if (session.stats) {
    renderStats(session.stats);
  }
}

function renderStats(stats) {
  $("#stat-bitrate").text(stats.bitrate ? formatBitrate(stats.bitrate) : "-");
  $("#stat-fps").text(stats.fps ? `${Math.round(stats.fps)} fps` : "-");
  $("#stat-resolution").text(stats.width ? `${stats.width}x${stats.height}` : "-");
  $("#stat-rtt").text(stats.rtt ? `${stats.rtt} ms` : "-");
  $("#stat-bytes").text(stats.bytes ? formatBytes(stats.bytes) : "-");
}

async function renderLog() {
  const stored = await chrome.storage.session.get("log");
  const log = stored.log ? stored.log : [];
  $("#log-list").html(log.slice().reverse().map(entry => `<li>${escapeHtml(new Date(entry.at).toLocaleTimeString())} - ${escapeHtml(entry.message)}</li>`).join(""));
}

function fillSettings() {
  $("#server-url").val(settings.serverUrl);
  $("#display-name").val(settings.displayName);
  $("#quality").val(settings.quality);
  $("#host-quality").val(settings.quality);
  $("#viewer-quality").val(settings.quality);
  $("#ice-servers").val(settings.iceServers);
  $("#capture-audio").prop("checked", settings.captureAudio);
  $("#control-default").prop("checked", settings.controlEnabled);
  $("#auto-reconnect").prop("checked", settings.autoReconnect);
  $("#auto-approve-reconnect").prop("checked", settings.autoApproveReconnect);
  $("#allow-relay-fallback").prop("checked", settings.allowRelayFallback);
}

function readSettings() {
  return {
    serverUrl: $("#server-url").val().trim(),
    displayName: $("#display-name").val().trim(),
    quality: $("#quality").val(),
    iceServers: $("#ice-servers").val().trim(),
    captureAudio: $("#capture-audio").prop("checked"),
    controlEnabled: $("#control-default").prop("checked"),
    autoReconnect: $("#auto-reconnect").prop("checked"),
    autoApproveReconnect: $("#auto-approve-reconnect").prop("checked"),
    allowRelayFallback: $("#allow-relay-fallback").prop("checked")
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
    $("#viewer-empty-text").text(emptyText);
  }

  $("#join").toggleClass("d-none", status !== "idle");
  $("#leave").toggleClass("d-none", status === "idle");
  $("#reconnect").toggleClass("d-none", status !== "error");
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

  const video = $("#viewer-video")[0];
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
  $("#viewer-stage").removeClass("has-video");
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
  const video = $("#viewer-video")[0];
  video.src = relay.objectUrl;
  relay.mediaSource.addEventListener("sourceopen", () => {
    relay.sourceBuffer = relay.mediaSource.addSourceBuffer(mimeType);
    relay.sourceBuffer.mode = "sequence";
    relay.sourceBuffer.addEventListener("updateend", pumpRelayQueue);
    pumpRelayQueue();
  }, { once: true });
  $("#viewer-stage").addClass("has-video");
  setViewerStatus("live");
  video.play().catch(() => {});
  startViewerStats();
}

async function handleOffer(sdp) {
  closeViewerPeer();
  viewer.peer = new RTCPeerConnection({ iceServers: iceServers() });

  viewer.peer.addEventListener("track", event => {
    const video = $("#viewer-video")[0];
    video.srcObject = event.streams[0];
    $("#viewer-stage").addClass("has-video");
    setViewerStatus("live");
    startViewerStats();
  });

  viewer.peer.addEventListener("datachannel", event => {
    viewer.channel = event.channel;
    viewer.channel.addEventListener("message", channelEvent => {
      const message = JSON.parse(channelEvent.data);

      if (message.kind === "control-state") {
        $("#control-state").text(message.enabled ? "Control allowed" : "View only").attr("class", message.enabled ? "badge text-bg-success" : "badge text-bg-secondary");
      } else if (message.kind === "pong") {
        $("#latency").text(`${Date.now() - message.at} ms control latency`);
      }
    });

    viewer.channel.addEventListener("open", () => {
      viewer.channel.send(JSON.stringify({ kind: "quality", preset: $("#viewer-quality").val() }));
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
  const wasm = await loadWasm();
  const normalized = wasm.normalize_room_code(room);

  if (!wasm.validate_room_code(normalized)) {
    throw new Error("room code is not valid");
  }

  const name = wasm.sanitize_display_name(settings.displayName);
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
      } else if (data.kind === "pong") {
        $("#latency").text(`${Date.now() - data.at} ms control latency`);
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
    const delay = wasm.reconnect_delay_ms(viewer.reconnectAttempt);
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
  const stage = $("#viewer-stage")[0];
  const video = $("#viewer-video")[0];
  const bounds = stage.getBoundingClientRect();
  const rect = contentRect(bounds.width, bounds.height, video.videoWidth, video.videoHeight);

  return normalizedPoint(event.clientX - bounds.left, event.clientY - bounds.top, rect);
}

$("#join").on("click", async () => {
  try {
    await joinViewer($("#join-code").val());
  } catch (error) {
    showError(error.message);
    setViewerStatus("idle");
  }
});

$("#join-code").on("keydown", event => {
  if (event.key === "Enter") {
    $("#join").trigger("click");
  }
});

$("#leave").on("click", leaveViewer);

$("#reconnect").on("click", async () => {
  const room = viewer.room;
  leaveViewer();
  await joinViewer(room);
});

$("#approve").on("click", async () => {
  await sendMessage({ type: "approve-viewer" });
});

$("#reject").on("click", async () => {
  await sendMessage({ type: "reject-viewer" });
});

$("#stop-host").on("click", async () => {
  const response = await sendMessage({ type: "stop-host" });
  session = response.session;
  renderSession();
});

$("#copy-room").on("click", async () => {
  await navigator.clipboard.writeText(session.room);
  showNotice("Room code copied.");
});

$("#control-toggle").on("change", async event => {
  await sendMessage({ type: "set-control", enabled: event.target.checked });
});

$("#host-quality").on("change", async event => {
  await sendMessage({ type: "set-quality", quality: event.target.value });
});

$("#viewer-quality").on("change", event => {
  if (viewer.channel && viewer.channel.readyState === "open") {
    viewer.channel.send(JSON.stringify({ kind: "quality", preset: event.target.value }));
  } else if (relay.active) {
    sendSignal({ kind: "quality", preset: event.target.value });
  }
});

$("#fullscreen").on("click", async () => {
  await $("#viewer-stage")[0].requestFullscreen();
});

$("#mute").on("click", event => {
  const video = $("#viewer-video")[0];
  video.muted = !video.muted;
  $(event.currentTarget).html(video.muted ? '<i data-lucide="volume-x"></i> Unmute' : '<i data-lucide="volume-2"></i> Mute');
  window.lucide.createIcons();
});

$("#snapshot").on("click", () => {
  const video = $("#viewer-video")[0];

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

$("#viewer-stage").on("click dblclick contextmenu", event => {
  if (viewer.status !== "live") {
    return;
  }

  event.preventDefault();
  $("#viewer-stage")[0].focus();
  const point = pointerPoint(event);

  if (point) {
    sendInput({ event: event.type === "dblclick" ? "dblclick" : "click", x: point.x, y: point.y, button: event.button });
  }
});

let lastMoveAt = 0;
$("#viewer-stage").on("mousemove", event => {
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

$("#viewer-stage").on("wheel", event => {
  if (viewer.status !== "live") {
    return;
  }

  event.preventDefault();
  const point = pointerPoint(event.originalEvent);

  if (point) {
    sendInput({ event: "wheel", x: point.x, y: point.y, deltaX: event.originalEvent.deltaX, deltaY: event.originalEvent.deltaY });
  }
});

$("#viewer-stage").on("keydown keyup", event => {
  if (viewer.status !== "live") {
    return;
  }

  event.preventDefault();
  sendInput({ event: "key", key: event.key, code: event.code, down: event.type === "keydown", modifiers: modifierMask(event) });
});

$("#settings-form").on("submit", async event => {
  event.preventDefault();
  clearError();

  try {
    const next = readSettings();
    const wasm = await loadWasm();

    if (!wasm.validate_server_url(next.serverUrl)) {
      throw new Error("server URL must start with ws:// or wss:// and include a host");
    }

    next.displayName = wasm.sanitize_display_name(next.displayName);
    await requestServerPermission(next.serverUrl);
    settings = await saveSettings(next);
    fillSettings();
    showNotice("Settings saved.");
  } catch (error) {
    showError(error.message);
  }
});

$("#test-server").on("click", async () => {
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

$("#reset-settings").on("click", async () => {
  settings = await saveSettings({ ...DEFAULT_SETTINGS });
  fillSettings();
  showNotice("Settings reset.");
});

$("#copy-diagnostics").on("click", async () => {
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
    $("#join-code").val(params.get("room"));
  }
}

init().catch(error => showError(error.message));
