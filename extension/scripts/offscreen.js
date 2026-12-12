import { hostSessionStatus, reconnectDelayMs, sanitizeDisplayName } from "./core.js";
import { QUALITY_PRESETS, signalingUrl } from "./protocol.js";

let socket = null;
let peer = null;
let channel = null;
let stream = null;
let config = null;
let approved = false;
let live = false;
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
let registered = false;
let serverInstance = "";
let heartbeatTimer = null;
let lastPongAt = 0;
window.__vimirrorHost = { get peer() { return peer; }, get stream() { return stream; }, get channel() { return channel; } };

function report(status, log, extra = {}) {
  chrome.runtime.sendMessage({ type: "host-event", session: { status, peerName: viewerName, room: config.room, registered, serverInstance, ...extra }, log }).catch(() => {});
}

function hostStatus() {
  return hostSessionStatus({ registered, approved, live, viewerName });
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
  live = Boolean(recorder && recorder.state !== "inactive");

  if (channel) {
    channel.close();
    channel = null;
  }

  if (peer) {
    peer.close();
    peer = null;
  }
}

async function createOffer() {
  closePeer();
  peer = new RTCPeerConnection({ iceServers: iceServers() });
  channel = peer.createDataChannel("vimirror-control");

  channel.addEventListener("open", () => {
    stopRelayFallback();
    live = true;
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
    if (!peer) {
      return;
    }

    if (peer.connectionState === "connected") {
      live = true;
      report("live", "");
    } else if (peer.connectionState === "failed") {
      closePeer();
      report(hostStatus(), "Viewer connection failed, waiting for the approved viewer to reconnect");
    } else if (peer.connectionState === "disconnected") {
      report(hostStatus(), "");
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
  live = Boolean(channel && channel.readyState === "open");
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
  live = true;
  report("live", "Peer to peer failed, relaying through the server");
}

async function approveViewer() {
  if (!registered || !socket || socket.readyState !== WebSocket.OPEN) {
    throw new Error("Room registration is lost. Wait for ViMirror to reconnect, or stop and share again.");
  }

  if (approved && (live || peer)) {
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
  if (!registered || !socket || socket.readyState !== WebSocket.OPEN) {
    throw new Error("Room registration is lost. Wait for ViMirror to reconnect, or stop and share again.");
  }

  const rejectedName = viewerName;
  sendSignal({ kind: "join-rejected" });
  approved = false;
  live = false;
  viewerName = "";
  report(hostStatus(), `Rejected viewer: ${rejectedName}`);
}

async function handleSignal(data) {
  if (data.kind === "join-request") {
    viewerName = data.name;

    if (approved) {
      if (viewerName !== lastApprovedName) {
        return;
      }

      sendSignal({ kind: "join-approved" });
      sendSignal({ kind: "control-state", enabled: config.settings.controlEnabled });

      if (!peer) {
        await createOffer();
        report(hostStatus(), `Approved viewer reconnected: ${viewerName}`);
      }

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
    approved = false;
    viewerName = "";
    report(hostStatus(), "Viewer left, still sharing");
  }
}

function isCurrentHost(generation, currentSocket) {
  return generation === hostGeneration && socket === currentSocket && config !== null;
}

function stopHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

function startHeartbeat(generation, currentSocket) {
  stopHeartbeat();
  lastPongAt = Date.now();
  heartbeatTimer = setInterval(() => {
    if (!isCurrentHost(generation, currentSocket)) {
      stopHeartbeat();
      return;
    }

    if (Date.now() - lastPongAt > 25000) {
      registered = false;
      report("reconnecting", `Room ${config.room} registration check timed out, reconnecting to re-register the same room`);
      currentSocket.close();
      return;
    }

    currentSocket.send(JSON.stringify({ type: "ping" }));
  }, 5000);
}

function scheduleReconnect(generation, reason) {
  if (generation !== hostGeneration || !config || reconnectTimer) {
    return;
  }

  if (!config.settings.autoReconnect) {
    report("error", `${reason} Room ${config.room} is no longer registered on the server. Stop sharing and share again.`);
    return;
  }

  reconnectAttempt += 1;
  const delay = Math.min(reconnectDelayMs(reconnectAttempt), 5000);
  report("reconnecting", `${reason} Reconnecting in ${Math.round(delay / 1000)}s to re-register room ${config.room}.`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSignaling(generation).catch(error => scheduleReconnect(generation, `Reconnect failed: ${error.message}.`));
  }, delay);
}

async function connectSignaling(generation) {
  const name = sanitizeDisplayName(config.settings.displayName);
  const currentSocket = new WebSocket(signalingUrl(config.settings.serverUrl, config.room, "host", name));
  socket = currentSocket;
  registered = false;
  let joinedSettled = false;
  let settleJoined;
  const joined = new Promise((resolve, reject) => settleJoined = { resolve, reject });
  const joinedTimer = setTimeout(() => {
    if (!joinedSettled) {
      joinedSettled = true;
      settleJoined.reject(new Error("Timed out waiting for the server to confirm room registration."));
      currentSocket.close();
    }
  }, 10000);

  currentSocket.addEventListener("open", () => {
    if (isCurrentHost(generation, currentSocket)) {
      report("connecting", `Connected to ViMirror server, registering room ${config.room}`);
    }
  });

  currentSocket.addEventListener("message", async event => {
    if (!isCurrentHost(generation, currentSocket)) {
      return;
    }

    const message = JSON.parse(event.data);

    if (message.type === "joined") {
      if (message.role !== "host" || message.room !== config.room || typeof message.instance !== "string" || !message.instance) {
        clearTimeout(joinedTimer);
        joinedSettled = true;
        settleJoined.reject(new Error("Server did not confirm this host room registration. Update or restart ViMirror, then share again."));
        currentSocket.close();
        return;
      }

      const previousInstance = serverInstance;
      serverInstance = message.instance;
      registered = true;
      reconnectAttempt = 0;
      clearTimeout(joinedTimer);
      joinedSettled = true;
      settleJoined.resolve();
      startHeartbeat(generation, currentSocket);
      report(hostStatus(), previousInstance && previousInstance !== serverInstance ? `ViMirror server restarted, re-registered the same room ${config.room}` : `Room ${config.room} registered on the ViMirror server`);
    } else if (message.type === "pong") {
      if (message.role !== "host" || message.room !== config.room || message.instance !== serverInstance || message.registered !== true) {
        registered = false;
        report("reconnecting", `Room ${config.room} registration changed, reconnecting to re-register the same room`);
        currentSocket.close();
        return;
      }

      lastPongAt = Date.now();
      report(hostStatus(), "");
    } else if (message.type === "peer-joined") {
      viewerName = message.name;

      if (!approved) {
        report("awaiting-approval", `Viewer joined: ${viewerName}`);
      } else {
        report(hostStatus(), "");
      }
    } else if (message.type === "peer-left") {
      stopRelayFallback();
      closePeer();
      approved = false;
      viewerName = "";
      report(hostStatus(), "Viewer left, still sharing");
    } else if (message.type === "signal") {
      await handleSignal(message.data);
    } else if (message.type === "error") {
      if (message.code === "registration_lost" || !joinedSettled) {
        registered = false;
        clearTimeout(joinedTimer);

        if (!joinedSettled) {
          joinedSettled = true;
          settleJoined.reject(new Error(`Server refused room registration: ${message.message}`));
        }

        report("reconnecting", `Room registration lost: ${message.message}. Reconnecting to re-register room ${config.room}.`);
        currentSocket.close();
      } else if (message.code !== "peer_not_connected") {
        report(hostStatus(), `Server message: ${message.message}`);
      }
    }
  });

  currentSocket.addEventListener("error", () => {
    if (isCurrentHost(generation, currentSocket)) {
      report(hostStatus(), `Host socket error in room ${config.room}, readyState ${currentSocket.readyState}`);
    }
  });

  currentSocket.addEventListener("close", event => {
    clearTimeout(joinedTimer);
    stopHeartbeat();
    const wasRegistered = registered;
    registered = false;

    if (!joinedSettled) {
      joinedSettled = true;
      settleJoined.reject(new Error("ViMirror server connection closed before room registration was confirmed."));
    }

    if (!isCurrentHost(generation, currentSocket)) {
      return;
    }

    stopRelayFallback();
    const detail = `close code ${event.code}${event.reason ? ` ${event.reason}` : ""}${event.wasClean ? "" : " unclean"}`;
    scheduleReconnect(generation, wasRegistered ? `Server connection lost (${detail}).` : `Room registration was not confirmed (${detail}).`);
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
    chrome.runtime.sendMessage({ type: "host-event", session: { status: hostStatus(), room: config.room, peerName: viewerName, registered, serverInstance, stats: { bitrate, fps, width, height, rtt, bytes } }, log: "" }).catch(() => {});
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
  live = false;
  registered = false;
  serverInstance = "";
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
  reconnectTimer = null;
  stopHeartbeat();
  registered = false;
  serverInstance = "";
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
  approved = false;
  live = false;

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
