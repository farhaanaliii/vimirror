import { reconnectDelayMs, sanitizeDisplayName } from "./core.js";
import { QUALITY_PRESETS, signalingUrl } from "./protocol.js";

let socket = null;
let peer = null;
let channel = null;
let stream = null;
let config = null;
let approved = false;
let viewerName = "";
let lastApprovedName = "";
let lastApprovedAt = 0;
let reconnectAttempt = 0;
let reconnectTimer = null;
let statsTimer = null;
let lastBytes = 0;
let lastStatsAt = 0;
let recorder = null;
let hostGeneration = 0;
window.__vimirrorHost = { get peer() { return peer; }, get stream() { return stream; }, get channel() { return channel; } };

function report(status, log, extra = {}) {
  chrome.runtime.sendMessage({ type: "host-event", session: { status, peerName: viewerName, room: config.room, ...extra }, log }).catch(() => {});
}

function sendSignal(data) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "signal", data }));
  }
}

function iceServers() {
  if (!config.settings.iceServers.trim()) {
    return [];
  }

  return config.settings.iceServers.split(",").map(url => ({ urls: url.trim() })).filter(server => server.urls);
}

async function applyQuality(name) {
  const preset = QUALITY_PRESETS[name];
  const sender = peer ? peer.getSenders().find(item => item.track && item.track.kind === "video") : null;

  if (!preset || !sender) {
    return;
  }

  const parameters = sender.getParameters();
  parameters.encodings = parameters.encodings && parameters.encodings.length ? parameters.encodings : [{}];
  parameters.encodings[0].maxBitrate = preset.maxBitrate;
  parameters.encodings[0].maxFramerate = preset.maxFps;
  parameters.encodings[0].scaleResolutionDownBy = preset.scale;
  await sender.setParameters(parameters);
}

async function captureStream() {
  const preset = QUALITY_PRESETS[config.settings.quality];
  const constraints = {
    audio: config.settings.captureAudio ? { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: config.streamId } } : false,
    video: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: config.streamId, maxWidth: config.viewport.width, maxHeight: config.viewport.height, maxFrameRate: preset.maxFps } }
  };

  stream = await navigator.mediaDevices.getUserMedia(constraints);
  stream.getVideoTracks()[0].addEventListener("ended", () => stopHost("capture ended"));
}

function closePeer() {
  if (channel) {
    channel.close();
    channel = null;
  }

  if (peer) {
    peer.close();
    peer = null;
  }

  approved = false;
}

async function createOffer() {
  closePeer();
  peer = new RTCPeerConnection({ iceServers: iceServers() });
  channel = peer.createDataChannel("vimirror-control");

  channel.addEventListener("open", () => {
    stopRelayFallback();
    report("live", `Viewer connected: ${viewerName}`);
    channel.send(JSON.stringify({ kind: "control-state", enabled: config.settings.controlEnabled }));
    startStats();
  });

  channel.addEventListener("message", async event => {
    const message = JSON.parse(event.data);

    if (message.kind === "input" || message.kind === "clipboard") {
      await forwardInput(message);
    } else if (message.kind === "quality") {
      config.settings.quality = message.preset;
      await applyQuality(message.preset);
    } else if (message.kind === "ping") {
      channel.send(JSON.stringify({ kind: "pong", at: message.at }));
    }
  });

  peer.addEventListener("icecandidate", event => {
    if (event.candidate) {
      sendSignal({ kind: "ice", candidate: event.candidate.toJSON() });
    }
  });

  peer.addEventListener("connectionstatechange", () => {
    if (peer && (peer.connectionState === "failed" || peer.connectionState === "disconnected")) {
      report("waiting", "Viewer connection lost, waiting for reconnect");
    }
  });

  for (const track of stream.getTracks()) {
    peer.addTrack(track, stream);
  }

  await applyQuality(config.settings.quality);
  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  sendSignal({ kind: "offer", sdp: offer.sdp });
}


function sendToViewer(data) {
  if (channel && channel.readyState === "open") {
    channel.send(JSON.stringify(data));
  } else {
    sendSignal(data);
  }
}

async function forwardInput(message) {
  const result = await chrome.runtime.sendMessage({ type: "host-input", event: message });

  if (message.kind === "clipboard" && result && result.clipboard) {
    sendToViewer(result.clipboard);
  }
}

function stopRelayFallback() {
  if (recorder && recorder.state !== "inactive") {
    recorder.stop();
  }

  recorder = null;
}

function startRelayFallback() {
  if (recorder || !stream || !socket || socket.readyState !== WebSocket.OPEN) {
    return;
  }

  const mimeType = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find(type => MediaRecorder.isTypeSupported(type));

  if (!mimeType) {
    report("error", "Relay fallback is not supported in this browser");
    return;
  }

  const preset = QUALITY_PRESETS[config.settings.quality];
  recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: preset.maxBitrate });
  recorder.addEventListener("dataavailable", async event => {
    if (event.data.size > 0 && socket && socket.readyState === WebSocket.OPEN) {
      socket.send(await event.data.arrayBuffer());
    }
  });
  sendSignal({ kind: "relay-start", mimeType });
  sendSignal({ kind: "control-state", enabled: config.settings.controlEnabled });
  recorder.start(250);
  report("live", "Peer to peer failed, relaying through the server");
}

async function approveViewer() {
  if (approved) {
    return;
  }

  approved = true;
  lastApprovedName = viewerName;
  lastApprovedAt = Date.now();
  sendSignal({ kind: "join-approved" });
  sendSignal({ kind: "control-state", enabled: config.settings.controlEnabled });
  report("connecting", `Approved viewer: ${viewerName}`);
  await createOffer();
}

function rejectViewer() {
  sendSignal({ kind: "join-rejected" });
  report("waiting", `Rejected viewer: ${viewerName}`);
  viewerName = "";
}

async function handleSignal(data) {
  if (data.kind === "join-request") {
    viewerName = data.name;

    if (approved) {
      sendSignal({ kind: "join-approved" });
      sendSignal({ kind: "control-state", enabled: config.settings.controlEnabled });
      return;
    }

    const reconnect = config.settings.autoApproveReconnect && viewerName === lastApprovedName && Date.now() - lastApprovedAt < 120000;

    if (reconnect) {
      await approveViewer();
    } else {
      report("awaiting-approval", `Viewer waiting for approval: ${viewerName}`);
    }
  } else if (data.kind === "answer" && peer) {
    await peer.setRemoteDescription({ type: "answer", sdp: data.sdp });
  } else if (data.kind === "ice" && peer) {
    await peer.addIceCandidate(data.candidate);
  } else if (data.kind === "relay-request") {
    startRelayFallback();
  } else if (data.kind === "input" || data.kind === "clipboard") {
    await forwardInput(data);
  } else if (data.kind === "quality") {
    config.settings.quality = data.preset;
    await applyQuality(data.preset);
  } else if (data.kind === "ping") {
    sendSignal({ kind: "pong", at: data.at });
  } else if (data.kind === "bye") {
    stopRelayFallback();
    closePeer();
    report("waiting", "Viewer left, still sharing");
  }
}

function isCurrentHost(generation, currentSocket) {
  return generation === hostGeneration && socket === currentSocket && config !== null;
}

async function connectSignaling(generation) {
  const name = sanitizeDisplayName(config.settings.displayName);
  const currentSocket = new WebSocket(signalingUrl(config.settings.serverUrl, config.room, "host", name));
  socket = currentSocket;
  let settleJoined;
  const joined = new Promise((resolve, reject) => settleJoined = { resolve, reject });
  const joinedTimer = setTimeout(() => settleJoined.reject(new Error("Timed out joining the ViMirror room.")), 10000);

  currentSocket.addEventListener("open", () => {
    if (!isCurrentHost(generation, currentSocket)) {
      return;
    }

    reconnectAttempt = 0;
    report(approved ? "connecting" : viewerName ? "awaiting-approval" : "waiting", "Connected to ViMirror server");
  });

  currentSocket.addEventListener("message", async event => {
    if (!isCurrentHost(generation, currentSocket)) {
      return;
    }

    const message = JSON.parse(event.data);

    if (message.type === "joined") {
      clearTimeout(joinedTimer);
      settleJoined.resolve();
    } else if (message.type === "peer-joined") {
      viewerName = message.name;

      if (!approved) {
        report("awaiting-approval", `Viewer joined: ${viewerName}`);
      }
    } else if (message.type === "peer-left") {
      stopRelayFallback();
      closePeer();
      viewerName = "";
      report("waiting", "Viewer left, still sharing");
    } else if (message.type === "signal") {
      await handleSignal(message.data);
    } else if (message.type === "error") {
      clearTimeout(joinedTimer);
      settleJoined.reject(new Error(`Server error: ${message.message}`));
      report("error", `Server error: ${message.message}`);
    }
  });

  currentSocket.addEventListener("close", async () => {
    clearTimeout(joinedTimer);
    settleJoined.reject(new Error("ViMirror server connection closed before the room was ready."));

    if (!isCurrentHost(generation, currentSocket) || !config.settings.autoReconnect) {
      return;
    }

    reconnectAttempt += 1;
    const delay = reconnectDelayMs(reconnectAttempt);
    report("reconnecting", `Server connection lost, retrying in ${Math.round(delay / 1000)}s`);
    reconnectTimer = setTimeout(() => connectSignaling(generation).catch(() => {}), delay);
  });

  await joined;
}

function startStats() {
  clearInterval(statsTimer);
  lastBytes = 0;
  lastStatsAt = Date.now();

  statsTimer = setInterval(async () => {
    if (!peer) {
      return;
    }

    const stats = await peer.getStats();
    let bytes = 0;
    let fps = 0;
    let width = 0;
    let height = 0;
    let rtt = 0;

    stats.forEach(reportItem => {
      if (reportItem.type === "outbound-rtp" && reportItem.kind === "video") {
        bytes = reportItem.bytesSent;
        fps = reportItem.framesPerSecond ? reportItem.framesPerSecond : 0;
        width = reportItem.frameWidth ? reportItem.frameWidth : 0;
        height = reportItem.frameHeight ? reportItem.frameHeight : 0;
      }

      if (reportItem.type === "candidate-pair" && reportItem.state === "succeeded" && reportItem.currentRoundTripTime) {
        rtt = Math.round(reportItem.currentRoundTripTime * 1000);
      }
    });

    const now = Date.now();
    const bitrate = lastBytes && now > lastStatsAt ? (bytes - lastBytes) * 8 * 1000 / (now - lastStatsAt) : 0;
    lastBytes = bytes;
    lastStatsAt = now;
    chrome.runtime.sendMessage({ type: "host-event", session: { status: "live", room: config.room, peerName: viewerName, stats: { bitrate, fps, width, height, rtt, bytes } }, log: "" }).catch(() => {});
  }, 2000);
}

async function startHost(message) {
  if (config) {
    stopHost("");
  }

  hostGeneration += 1;
  const generation = hostGeneration;
  config = message;
  viewerName = "";
  approved = false;
  reconnectAttempt = 0;
  await captureStream();

  if (generation !== hostGeneration) {
    return;
  }

  await connectSignaling(generation);
}

function stopHost(reason) {
  hostGeneration += 1;
  clearTimeout(reconnectTimer);
  clearInterval(statsTimer);
  stopRelayFallback();
  sendSignal({ kind: "bye" });
  closePeer();

  if (stream) {
    for (const track of stream.getTracks()) {
      track.stop();
    }

    stream = null;
  }

  if (socket) {
    socket.close();
    socket = null;
  }

  config = null;
  viewerName = "";

  if (reason) {
    chrome.runtime.sendMessage({ type: "stop-host", reason }).catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message.type.startsWith("offscreen-")) {
    return false;
  }

  const run = async () => {
    if (message.type === "offscreen-start-host") {
      await startHost(message);
    } else if (message.type === "offscreen-stop-host") {
      stopHost("");
    } else if (message.type === "offscreen-approve-viewer") {
      if (!config) {
        return { ok: false, error: "Sharing is not active." };
      }

      await approveViewer();
    } else if (message.type === "offscreen-reject-viewer") {
      if (!config) {
        return { ok: false, error: "Sharing is not active." };
      }

      rejectViewer();
    } else if (message.type === "offscreen-set-control") {
      if (!config) {
        return { ok: false, error: "Sharing is not active." };
      }

      config.settings.controlEnabled = message.enabled;

      sendSignal({ kind: "control-state", enabled: message.enabled });

      if (channel && channel.readyState === "open") {
        channel.send(JSON.stringify({ kind: "control-state", enabled: message.enabled }));
      }
    } else if (message.type === "offscreen-set-quality") {
      if (!config) {
        return { ok: false, error: "Sharing is not active." };
      }

      config.settings.quality = message.quality;
      await applyQuality(message.quality);
    } else {
      return { ok: false, error: "unknown offscreen message" };
    }

    return { ok: true };
  };

  run().then(sendResponse).catch(error => sendResponse({ ok: false, error: String(error.message ? error.message : error) }));
  return true;
});
