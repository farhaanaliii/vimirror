import { AlertBox, DEFAULT_SETTINGS, ExtensionStore, StatusBadge } from "./common.js";
import { WAITING_APPROVAL_TEXT, approvalRequestText, isTerminalJoinError, joinErrorText, normalizeRoomCode, reconnectDelayMs, ROOM_CODE_FORMAT_ERROR, sanitizeDisplayName, validateRoomCode, validateServerUrl } from "./core.js";
import { contentRect, formatBitrate, formatBytes, modifierMask, normalizedPoint, checkViMirrorServer, signalingUrl } from "./protocol.js";

class ViewerSession {
  constructor(refs, callbacks) {
    this.refs = refs;
    this.callbacks = callbacks;
    this.socket = null;
    this.peer = null;
    this.channel = null;
    this.room = "";
    this.status = "idle";
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.joinedRoom = false;
    this.statsTimer = null;
    this.lastBytes = 0;
    this.lastStatsAt = 0;
    this.pingTimer = null;
    this.relay = { active: false, mediaSource: null, sourceBuffer: null, queue: [], bytes: 0, objectUrl: "" };
  }

  setStatus(status, emptyText) {
    this.status = status;
    this.callbacks.onStatusChange(status, emptyText);
  }

  iceServers() {
    const settings = this.callbacks.getSettings();

    if (!settings.iceServers.trim()) {
      return [];
    }

    return settings.iceServers.split(",").map(url => ({ urls: url.trim() })).filter(server => server.urls);
  }

  sendSignal(data) {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: "signal", data }));
    }
  }

  sendInput(event) {
    if (this.channel && this.channel.readyState === "open") {
      this.channel.send(JSON.stringify({ kind: "input", ...event }));
    } else if (this.relay.active) {
      this.sendSignal({ kind: "input", ...event });
    }
  }

  sendQuality(preset) {
    if (this.channel && this.channel.readyState === "open") {
      this.channel.send(JSON.stringify({ kind: "quality", preset }));
    } else if (this.relay.active) {
      this.sendSignal({ kind: "quality", preset });
    }
  }

  pointerPoint(event) {
    const bounds = this.refs.stage.getBoundingClientRect();
    const rect = contentRect(bounds.width, bounds.height, this.refs.video.videoWidth, this.refs.video.videoHeight);
    return normalizedPoint(event.clientX - bounds.left, event.clientY - bounds.top, rect);
  }

  closePeer() {
    clearInterval(this.statsTimer);
    clearInterval(this.pingTimer);

    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }

    if (this.peer) {
      this.peer.close();
      this.peer = null;
    }

    this.refs.video.srcObject = null;
    this.refs.video.removeAttribute("src");
    this.relay.active = false;
    this.relay.sourceBuffer = null;
    this.relay.queue = [];

    if (this.relay.objectUrl) {
      URL.revokeObjectURL(this.relay.objectUrl);
      this.relay.objectUrl = "";
    }

    this.relay.mediaSource = null;
    this.refs.stage.classList.remove("has-video");
  }

  leave() {
    clearTimeout(this.reconnectTimer);
    this.sendSignal({ kind: "bye" });
    this.closePeer();

    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }

    this.room = "";
    this.joinedRoom = false;
    this.setStatus("idle", "Enter a room code to watch a mirrored tab.");
  }

  closeRoom() {
    clearTimeout(this.reconnectTimer);
    this.closePeer();
    this.room = "";
    this.joinedRoom = false;

    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.close();
    }

    this.setStatus("idle", "Host stopped sharing and the room was closed. Ask the host to share again, then enter the new room code.");
  }

  async join(room) {
    this.callbacks.clearError();
    const normalized = normalizeRoomCode(room);

    if (!validateRoomCode(normalized)) {
      throw new Error(ROOM_CODE_FORMAT_ERROR);
    }

    const settings = this.callbacks.getSettings();

    if (!validateServerUrl(settings.serverUrl)) {
      throw new Error(`Server URL is invalid: ${settings.serverUrl}. Copy the exact ws:// address shown in the ViMirror app.`);
    }

    await checkViMirrorServer(settings.serverUrl);
    const name = sanitizeDisplayName(settings.displayName);
    this.room = normalized;
    this.joinedRoom = false;
    this.setStatus("joining", "Connecting to the ViMirror server...");
    this.socket = new WebSocket(signalingUrl(settings.serverUrl, normalized, "viewer", name));
    this.socket.binaryType = "arraybuffer";
    this.socket.addEventListener("open", () => this.onSocketOpen(name));
    this.socket.addEventListener("message", event => this.onSocketMessage(event, name));
    this.socket.addEventListener("close", event => this.onSocketClose(event));
  }

  onSocketOpen(name) {
    this.setStatus("joining", "Connected to the ViMirror server, checking room registration...");
  }

  failJoin(message, emptyText = message) {
    clearTimeout(this.reconnectTimer);
    this.joinedRoom = false;
    this.closePeer();

    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.close();
    }

    this.setStatus("error", emptyText);
    this.callbacks.onError(message);
  }

  async onSocketMessage(event, name) {
    if (event.data instanceof ArrayBuffer) {
      this.appendRelayChunk(event.data);
      return;
    }

    const message = JSON.parse(event.data);

    if (message.type === "joined") {
      if (message.role !== "viewer" || message.room !== this.room || typeof message.instance !== "string" || !message.instance) {
        this.failJoin("The server did not confirm this room registration. Update or restart ViMirror, then join again.");
        return;
      }

      this.joinedRoom = true;
      this.serverInstance = message.instance;
      this.reconnectAttempt = 0;
      this.setStatus("waiting-approval", WAITING_APPROVAL_TEXT);
      this.sendSignal({ kind: "join-request", name });
    } else if (message.type === "peer-joined") {
      this.sendSignal({ kind: "join-request", name });
    } else if (message.type === "room-closed" || message.type === "peer-left") {
      this.closeRoom();
    } else if (message.type === "error") {
      if (isTerminalJoinError(message)) {
        this.failJoin(joinErrorText(message), message.code === "room_full" || message.message === "room is full" ? "That room already has a viewer." : "Room not found. Check the host window, server URL, or ask the host to share again.");
        return;
      }

      this.setStatus("error", message.message);
      this.callbacks.onError(message.message);
    } else if (message.type === "signal") {
      await this.onSignal(message.data);
    }
  }

  async onSignal(data) {
    if (data.kind === "join-approved") {
      this.setStatus("connecting", "Approved. Connecting video...");
    } else if (data.kind === "join-rejected") {
      this.leave();
      this.callbacks.onError("The host rejected the join request. If this was a mistake, join again and ask the host to click Approve in the ViMirror host window.");
    } else if (data.kind === "relay-start") {
      this.startRelayPlayback(data.mimeType);
    } else if (data.kind === "control-state" || data.kind === "pong") {
      this.onControlMessage(data);
    } else if (data.kind === "offer") {
      await this.handleOffer(data.sdp);
    } else if (data.kind === "ice" && this.peer) {
      await this.peer.addIceCandidate(data.candidate);
    } else if (data.kind === "bye") {
      this.closeRoom();
    }
  }

  onSocketClose(event) {
    if (event && this.socket && event.target !== this.socket) {
      return;
    }

    if (!this.room || this.status === "idle" || this.status === "error" || !this.joinedRoom) {
      if (this.room && this.status === "joining") {
        this.failJoin("Server connection closed before room registration was confirmed. Check the ViMirror app and join again.");
      }

      return;
    }

    this.joinedRoom = false;

    if (!this.callbacks.getSettings().autoReconnect) {
      this.setStatus("error", "Server connection lost.");
      return;
    }

    this.reconnectAttempt += 1;
    const delay = reconnectDelayMs(this.reconnectAttempt);
    this.setStatus("reconnecting", `Server connection lost, retrying in ${Math.round(delay / 1000)}s...`);
    this.reconnectTimer = setTimeout(() => this.join(this.room).catch(error => this.callbacks.onError(error.message)), delay);
  }

  onControlMessage(message) {
    if (message.kind === "control-state") {
      this.callbacks.onControlState(message.enabled);
    } else if (message.kind === "pong") {
      this.callbacks.onLatency(Date.now() - message.at);
    }
  }

  async handleOffer(sdp) {
    this.closePeer();
    this.peer = new RTCPeerConnection({ iceServers: this.iceServers() });
    this.peer.addEventListener("track", event => this.onPeerTrack(event));
    this.peer.addEventListener("datachannel", event => this.onDataChannel(event));
    this.peer.addEventListener("icecandidate", event => this.onIceCandidate(event));
    this.peer.addEventListener("connectionstatechange", () => this.onConnectionStateChange());
    await this.peer.setRemoteDescription({ type: "offer", sdp });
    const answer = await this.peer.createAnswer();
    await this.peer.setLocalDescription(answer);
    this.sendSignal({ kind: "answer", sdp: answer.sdp });
    setTimeout(() => this.requestRelayFallback(), 8000);
  }

  onPeerTrack(event) {
    this.refs.video.srcObject = event.streams[0];
    this.refs.stage.classList.add("has-video");
    this.setStatus("live");
    this.startStats();
  }

  onDataChannel(event) {
    this.channel = event.channel;
    this.channel.addEventListener("message", channelEvent => this.onControlMessage(JSON.parse(channelEvent.data)));
    this.channel.addEventListener("open", () => this.onChannelOpen());
  }

  onChannelOpen() {
    this.channel.send(JSON.stringify({ kind: "quality", preset: this.callbacks.getViewerQuality() }));
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.channel && this.channel.readyState === "open") {
        this.channel.send(JSON.stringify({ kind: "ping", at: Date.now() }));
      }
    }, 3000);
  }

  onIceCandidate(event) {
    if (event.candidate) {
      this.sendSignal({ kind: "ice", candidate: event.candidate.toJSON() });
    }
  }

  onConnectionStateChange() {
    if (this.peer && this.peer.connectionState === "failed") {
      this.setStatus("error", "Connection failed. Reconnect or ask the host to share again.");
    }
  }

  requestRelayFallback() {
    if (this.peer && this.peer.connectionState !== "connected" && this.callbacks.getSettings().allowRelayFallback && !this.relay.active) {
      this.setStatus("connecting", "Peer to peer is blocked, relaying through the server...");
      this.sendSignal({ kind: "relay-request" });
    }
  }

  startRelayPlayback(mimeType) {
    this.closePeer();
    this.relay.active = true;
    this.relay.bytes = 0;
    this.relay.mediaSource = new MediaSource();
    this.relay.objectUrl = URL.createObjectURL(this.relay.mediaSource);
    this.refs.video.src = this.relay.objectUrl;
    this.relay.mediaSource.addEventListener("sourceopen", () => this.onRelaySourceOpen(mimeType), { once: true });
    this.refs.stage.classList.add("has-video");
    this.setStatus("live");
    this.refs.video.play().catch(() => {});
    this.startStats();
  }

  onRelaySourceOpen(mimeType) {
    this.relay.sourceBuffer = this.relay.mediaSource.addSourceBuffer(mimeType);
    this.relay.sourceBuffer.mode = "sequence";
    this.relay.sourceBuffer.addEventListener("updateend", this.pumpRelayQueue);
    this.pumpRelayQueue();
  }

  appendRelayChunk(chunk) {
    this.relay.bytes += chunk.byteLength;
    this.relay.queue.push(chunk);
    this.pumpRelayQueue();
  }

  pumpRelayQueue = () => {
    if (!this.relay.sourceBuffer || this.relay.sourceBuffer.updating || this.relay.queue.length === 0) {
      return;
    }

    try {
      this.relay.sourceBuffer.appendBuffer(this.relay.queue.shift());
    } catch (error) {
      this.callbacks.onError(`Relay playback failed: ${error.message}`);
    }
  };

  startStats() {
    clearInterval(this.statsTimer);
    this.lastBytes = 0;
    this.lastStatsAt = Date.now();
    this.statsTimer = setInterval(() => this.collectStats(), 2000);
  }

  async collectStats() {
    if (!this.peer) {
      return;
    }

    const stats = await this.peer.getStats();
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
    const bitrate = this.lastBytes && now > this.lastStatsAt ? (bytes - this.lastBytes) * 8 * 1000 / (now - this.lastStatsAt) : 0;
    this.lastBytes = bytes;
    this.lastStatsAt = now;
    this.callbacks.onStats({ bitrate, fps, width, height, rtt, bytes });
  }
}

class SettingsForm {
  constructor(refs, callbacks) {
    this.refs = refs;
    this.callbacks = callbacks;
  }

  bindEvents() {
    this.refs.settingsForm.addEventListener("submit", this.onSubmit);
    this.refs.testServer.addEventListener("click", this.onTestClick);
    this.refs.resetSettings.addEventListener("click", this.onResetClick);
  }

  fill(settings) {
    this.refs.serverUrl.value = settings.serverUrl;
    this.refs.displayName.value = settings.displayName;
    this.refs.quality.value = settings.quality;
    this.refs.hostQuality.value = settings.quality;
    this.refs.viewerQuality.value = settings.quality;
    this.refs.iceServers.value = settings.iceServers;
    this.refs.captureAudio.checked = settings.captureAudio;
    this.refs.controlDefault.checked = settings.controlEnabled;
    this.refs.autoReconnect.checked = settings.autoReconnect;
    this.refs.autoApproveReconnect.checked = settings.autoApproveReconnect;
    this.refs.allowRelayFallback.checked = settings.allowRelayFallback;
  }

  read() {
    return {
      serverUrl: this.refs.serverUrl.value.trim(),
      displayName: this.refs.displayName.value.trim(),
      quality: this.refs.quality.value,
      iceServers: this.refs.iceServers.value.trim(),
      captureAudio: this.refs.captureAudio.checked,
      controlEnabled: this.refs.controlDefault.checked,
      autoReconnect: this.refs.autoReconnect.checked,
      autoApproveReconnect: this.refs.autoApproveReconnect.checked,
      allowRelayFallback: this.refs.allowRelayFallback.checked
    };
  }

  async requestServerPermission(serverUrl) {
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

  onSubmit = async event => {
    event.preventDefault();
    this.callbacks.clearError();

    try {
      const next = this.read();

      if (!validateServerUrl(next.serverUrl)) {
        throw new Error("server URL must start with ws:// or wss:// and include a host");
      }

      next.displayName = sanitizeDisplayName(next.displayName);
      await this.requestServerPermission(next.serverUrl);
      const saved = await ExtensionStore.saveSettings(next);
      this.callbacks.onSaved(saved);
      this.fill(saved);

      try {
        await checkViMirrorServer(next.serverUrl);
        this.callbacks.onNotice(`Settings saved. ViMirror is reachable at ${next.serverUrl}.`);
      } catch (error) {
        this.callbacks.onError(`Settings saved, but ${error.message}`);
      }
    } catch (error) {
      this.callbacks.onError(error.message);
    }
  };

  onTestClick = async () => {
    this.callbacks.clearError();

    try {
      const next = this.read();

      if (!validateServerUrl(next.serverUrl)) {
        throw new Error(`Server URL is invalid: ${next.serverUrl}. Copy the exact ws:// address shown in the ViMirror app.`);
      }

      await this.requestServerPermission(next.serverUrl);
      await checkViMirrorServer(next.serverUrl);
      this.callbacks.onNotice(`ViMirror is reachable at ${next.serverUrl}.`);
    } catch (error) {
      this.callbacks.onError(error.message);
    }
  };

  onResetClick = async () => {
    const saved = await ExtensionStore.saveSettings({ ...DEFAULT_SETTINGS });
    this.callbacks.onSaved(saved);
    this.fill(saved);
    this.callbacks.onNotice("Settings reset.");
  };
}

class AppPage {
  constructor() {
    this.refs = {
      statusPill: document.getElementById("status-pill"),
      statusText: document.getElementById("status-text"),
      error: document.getElementById("error"),
      notice: document.getElementById("notice"),
      hostRoom: document.getElementById("host-room"),
      roomCode: document.getElementById("room-code"),
      copyRoom: document.getElementById("copy-room"),
      approvalBox: document.getElementById("approval-box"),
      approvalText: document.getElementById("approval-text"),
      approve: document.getElementById("approve"),
      reject: document.getElementById("reject"),
      openHost: document.getElementById("open-host"),
      openHostCard: document.getElementById("open-host-card"),
      controlToggle: document.getElementById("control-toggle"),
      hostQuality: document.getElementById("host-quality"),
      stopHost: document.getElementById("stop-host"),
      joinCode: document.getElementById("join-code"),
      join: document.getElementById("join"),
      leave: document.getElementById("leave"),
      stage: document.getElementById("viewer-stage"),
      video: document.getElementById("viewer-video"),
      viewerEmptyText: document.getElementById("viewer-empty-text"),
      viewerQuality: document.getElementById("viewer-quality"),
      fullscreen: document.getElementById("fullscreen"),
      mute: document.getElementById("mute"),
      snapshot: document.getElementById("snapshot"),
      reconnect: document.getElementById("reconnect"),
      controlState: document.getElementById("control-state"),
      latency: document.getElementById("latency"),
      settingsForm: document.getElementById("settings-form"),
      serverUrl: document.getElementById("server-url"),
      displayName: document.getElementById("display-name"),
      quality: document.getElementById("quality"),
      iceServers: document.getElementById("ice-servers"),
      captureAudio: document.getElementById("capture-audio"),
      controlDefault: document.getElementById("control-default"),
      autoReconnect: document.getElementById("auto-reconnect"),
      allowRelayFallback: document.getElementById("allow-relay-fallback"),
      autoApproveReconnect: document.getElementById("auto-approve-reconnect"),
      testServer: document.getElementById("test-server"),
      resetSettings: document.getElementById("reset-settings"),
      copyDiagnostics: document.getElementById("copy-diagnostics"),
      statRole: document.getElementById("stat-role"),
      statState: document.getElementById("stat-state"),
      statPeer: document.getElementById("stat-peer"),
      statBitrate: document.getElementById("stat-bitrate"),
      statFps: document.getElementById("stat-fps"),
      statResolution: document.getElementById("stat-resolution"),
      statRtt: document.getElementById("stat-rtt"),
      statBytes: document.getElementById("stat-bytes"),
      logList: document.getElementById("log-list")
    };
    this.settings = { ...DEFAULT_SETTINGS };
    this.session = { role: "idle", status: "idle" };
    this.previousHostStatus = "idle";
    this.lastMoveAt = 0;
    this.statusBadge = new StatusBadge(this.refs.statusPill, this.refs.statusText);
    this.errorAlert = new AlertBox(this.refs.error);
    this.noticeAlert = new AlertBox(this.refs.notice);
    this.viewer = new ViewerSession({ stage: this.refs.stage, video: this.refs.video }, {
      getSettings: () => this.settings,
      getViewerQuality: () => this.refs.viewerQuality.value,
      clearError: () => this.errorAlert.clear(),
      onError: message => this.errorAlert.show(message),
      onStatusChange: (status, emptyText) => this.onViewerStatusChange(status, emptyText),
      onStats: stats => this.renderStats(stats),
      onControlState: enabled => this.onControlState(enabled),
      onLatency: latencyMs => this.onLatency(latencyMs)
    });
    this.settingsForm = new SettingsForm(this.refs, {
      clearError: () => this.errorAlert.clear(),
      onError: message => this.errorAlert.show(message),
      onNotice: message => this.noticeAlert.show(message, 3500),
      onSaved: settings => this.settings = settings
    });
  }

  async init() {
    this.bindEvents();
    this.settings = await ExtensionStore.loadSettings();
    const sessionResponse = await ExtensionStore.sendMessage({ type: "get-session" });
    this.session = sessionResponse.session;
    this.settingsForm.fill(this.settings);
    this.renderSession();
    await this.renderLog();
    window.lucide.createIcons();
    const params = new URLSearchParams(location.search);

    if (params.has("room")) {
      this.refs.joinCode.value = params.get("room");
    }
  }

  bindEvents() {
    this.bindHostControls();
    this.bindViewerControls();
    this.bindStageInput();
    this.settingsForm.bindEvents();
    this.refs.copyDiagnostics.addEventListener("click", this.onCopyDiagnosticsClick);
    chrome.storage.session.onChanged.addListener(this.onStorageChanged);
  }

  bindHostControls() {
    this.refs.approve.addEventListener("click", this.onApproveClick);
    this.refs.reject.addEventListener("click", this.onRejectClick);
    this.refs.openHost.addEventListener("click", this.onOpenHostClick);
    this.refs.openHostCard.addEventListener("click", this.onOpenHostClick);
    this.refs.stopHost.addEventListener("click", this.onStopHostClick);
    this.refs.copyRoom.addEventListener("click", this.onCopyRoomClick);
    this.refs.controlToggle.addEventListener("change", this.onControlToggleChange);
    this.refs.hostQuality.addEventListener("change", this.onHostQualityChange);
  }

  bindViewerControls() {
    this.refs.join.addEventListener("click", this.onJoinClick);
    this.refs.joinCode.addEventListener("keydown", this.onJoinCodeKeydown);
    this.refs.leave.addEventListener("click", this.onLeaveClick);
    this.refs.reconnect.addEventListener("click", this.onReconnectClick);
    this.refs.viewerQuality.addEventListener("change", this.onViewerQualityChange);
    this.refs.fullscreen.addEventListener("click", this.onFullscreenClick);
    this.refs.mute.addEventListener("click", this.onMuteClick);
    this.refs.snapshot.addEventListener("click", this.onSnapshotClick);
  }

  bindStageInput() {
    for (const name of ["click", "dblclick", "contextmenu"]) {
      this.refs.stage.addEventListener(name, this.onStageClick);
    }

    this.refs.stage.addEventListener("mousemove", this.onStageMouseMove);
    this.refs.stage.addEventListener("wheel", this.onStageWheel);

    for (const name of ["keydown", "keyup"]) {
      this.refs.stage.addEventListener(name, this.onStageKey);
    }
  }

  currentStatus() {
    return this.viewer.status !== "idle" ? this.viewer.status : this.session.status;
  }

  renderSession() {
    const status = this.currentStatus();
    this.statusBadge.render(status);
    this.refs.hostRoom.classList.toggle("d-none", !this.session.room);
    this.refs.roomCode.textContent = this.session.room ? this.session.room : "----";
    const awaiting = this.session.status === "awaiting-approval";
    this.refs.approvalBox.classList.toggle("d-none", !awaiting);
    this.refs.approvalText.textContent = approvalRequestText(this.session.peerName, this.session.controlEnabled !== false);
    this.refs.approve.disabled = false;
    this.refs.reject.disabled = false;
    this.refs.openHostCard.classList.toggle("d-none", this.session.role !== "host");
    const openHostLabel = awaiting ? "approve" : "open";

    if (this.refs.openHostCard.dataset.label !== openHostLabel) {
      this.refs.openHostCard.dataset.label = openHostLabel;
      this.refs.openHostCard.innerHTML = awaiting ? '<i data-lucide="app-window"></i> Open host window to approve' : '<i data-lucide="app-window"></i> Open host window';
      window.lucide.createIcons();
    }
    this.refs.stopHost.classList.toggle("d-none", this.session.role !== "host");
    this.refs.controlToggle.checked = this.session.controlEnabled !== false;
    this.refs.controlToggle.disabled = this.session.role !== "host";

    if (awaiting && this.previousHostStatus !== "awaiting-approval") {
      this.refs.approvalBox.scrollIntoView({ block: "nearest" });
      this.refs.approvalBox.focus({ preventScroll: true });
    }

    this.previousHostStatus = this.session.status;
    this.refs.statRole.textContent = this.viewer.status !== "idle" ? "Viewer" : this.session.role === "host" ? "Host" : "Idle";
    this.refs.statState.textContent = StatusBadge.labels[status] ? StatusBadge.labels[status] : status;
    this.refs.statPeer.textContent = this.session.peerName ? this.session.peerName : this.viewer.room ? `Room ${this.viewer.room}` : "None";

    if (this.session.stats) {
      this.renderStats(this.session.stats);
    }
  }

  renderStats(stats) {
    this.refs.statBitrate.textContent = stats.bitrate ? formatBitrate(stats.bitrate) : "-";
    this.refs.statFps.textContent = stats.fps ? `${Math.round(stats.fps)} fps` : "-";
    this.refs.statResolution.textContent = stats.width ? `${stats.width}x${stats.height}` : "-";
    this.refs.statRtt.textContent = stats.rtt ? `${stats.rtt} ms` : "-";
    this.refs.statBytes.textContent = stats.bytes ? formatBytes(stats.bytes) : "-";
  }

  async renderLog() {
    const stored = await chrome.storage.session.get("log");
    const log = stored.log ? stored.log : [];
    const items = log.slice().reverse().map(entry => {
      const item = document.createElement("li");
      item.className = "list-group-item";
      item.textContent = `${new Date(entry.at).toLocaleTimeString()} - ${entry.message}`;
      return item;
    });
    this.refs.logList.replaceChildren(...items);
  }

  onViewerStatusChange(status, emptyText) {
    if (emptyText) {
      this.refs.viewerEmptyText.textContent = emptyText;
    }

    this.refs.join.classList.toggle("d-none", status !== "idle");
    this.refs.leave.classList.toggle("d-none", status === "idle");
    this.refs.reconnect.classList.toggle("d-none", status !== "error");
    this.renderSession();
  }

  onControlState(enabled) {
    this.refs.controlState.textContent = enabled ? "Control allowed" : "View only";
    this.refs.controlState.classList.remove("d-none");
    this.refs.controlState.classList.toggle("text-bg-success", enabled);
    this.refs.controlState.classList.toggle("text-bg-secondary", !enabled);
  }

  onLatency(latencyMs) {
    this.refs.latency.textContent = `${latencyMs} ms control latency`;
  }

  onJoinClick = async () => {
    this.viewer.reconnectAttempt = 0;

    try {
      await this.viewer.join(this.refs.joinCode.value);
    } catch (error) {
      this.errorAlert.show(error.message);
      this.viewer.setStatus("idle");
    }
  };

  onJoinCodeKeydown = event => {
    if (event.key === "Enter") {
      this.refs.join.click();
    }
  };

  onLeaveClick = () => {
    this.viewer.leave();
  };

  onReconnectClick = async () => {
    const room = this.viewer.room ? this.viewer.room : this.refs.joinCode.value;
    this.viewer.leave();

    try {
      await this.viewer.join(room);
    } catch (error) {
      this.errorAlert.show(error.message);
      this.viewer.setStatus("idle");
    }
  };

  decideViewer = async type => {
    this.errorAlert.clear();
    this.refs.approve.disabled = true;
    this.refs.reject.disabled = true;
    const response = await ExtensionStore.sendMessage({ type });

    if (!response.ok) {
      this.refs.approve.disabled = false;
      this.refs.reject.disabled = false;
      this.errorAlert.show(response.error);
    }
  };

  onApproveClick = () => this.decideViewer("approve-viewer");

  onRejectClick = () => this.decideViewer("reject-viewer");

  onOpenHostClick = async () => {
    this.errorAlert.clear();
    const response = await ExtensionStore.sendMessage({ type: "open-host-window", tabId: this.session.tabId });

    if (!response.ok) {
      this.errorAlert.show(response.error);
    }
  };

  onStopHostClick = async () => {
    const response = await ExtensionStore.sendMessage({ type: "stop-host" });

    if (!response.ok || !response.session || typeof response.session.role !== "string") {
      this.errorAlert.show(response.error ? response.error : "ViMirror background returned no session. Reload the extension and try again.");
      return;
    }

    this.session = response.session;
    this.renderSession();
  };

  onCopyRoomClick = async () => {
    try {
      await navigator.clipboard.writeText(this.session.room);
      this.noticeAlert.show("Room code copied.", 3500);
    } catch {
      this.errorAlert.show("Copy failed. Select the room code above and copy it manually.");
    }
  };

  onControlToggleChange = async event => {
    const response = await ExtensionStore.sendMessage({ type: "set-control", enabled: event.target.checked });

    if (!response.ok) {
      this.errorAlert.show(response.error);
      this.renderSession();
    }
  };

  onHostQualityChange = async event => {
    await ExtensionStore.sendMessage({ type: "set-quality", quality: event.target.value });
  };

  onViewerQualityChange = event => {
    this.viewer.sendQuality(event.target.value);
  };

  onFullscreenClick = async () => {
    await this.refs.stage.requestFullscreen();
  };

  onMuteClick = () => {
    this.refs.video.muted = !this.refs.video.muted;
    this.refs.mute.innerHTML = this.refs.video.muted ? '<i data-lucide="volume-x"></i> Unmute' : '<i data-lucide="volume-2"></i> Mute';
    window.lucide.createIcons();
  };

  onSnapshotClick = () => {
    if (!this.refs.video.videoWidth) {
      this.errorAlert.show("No video to snapshot yet.");
      return;
    }

    const canvas = document.createElement("canvas");
    canvas.width = this.refs.video.videoWidth;
    canvas.height = this.refs.video.videoHeight;
    canvas.getContext("2d").drawImage(this.refs.video, 0, 0);
    const link = document.createElement("a");
    link.href = canvas.toDataURL("image/png");
    link.download = `vimirror-${Date.now()}.png`;
    link.click();
  };

  onCopyDiagnosticsClick = async () => {
    const diagnostics = { version: chrome.runtime.getManifest().version, settings: { ...this.settings, iceServers: this.settings.iceServers ? "configured" : "" }, session: this.session, viewerStatus: this.viewer.status, userAgent: navigator.userAgent };
    await navigator.clipboard.writeText(JSON.stringify(diagnostics, null, 2));
    this.noticeAlert.show("Diagnostics copied.", 3500);
  };

  onStageClick = event => {
    if (this.viewer.status !== "live") {
      return;
    }

    event.preventDefault();
    this.refs.stage.focus();
    const point = this.viewer.pointerPoint(event);

    if (point) {
      this.viewer.sendInput({ event: event.type === "dblclick" ? "dblclick" : "click", x: point.x, y: point.y, button: event.button });
    }
  };

  onStageMouseMove = event => {
    const now = Date.now();

    if (this.viewer.status !== "live" || now - this.lastMoveAt < 50) {
      return;
    }

    this.lastMoveAt = now;
    const point = this.viewer.pointerPoint(event);

    if (point) {
      this.viewer.sendInput({ event: "move", x: point.x, y: point.y });
    }
  };

  onStageWheel = event => {
    if (this.viewer.status !== "live") {
      return;
    }

    event.preventDefault();
    const point = this.viewer.pointerPoint(event);

    if (point) {
      this.viewer.sendInput({ event: "wheel", x: point.x, y: point.y, deltaX: event.deltaX, deltaY: event.deltaY });
    }
  };

  onStageKey = event => {
    if (this.viewer.status !== "live") {
      return;
    }

    event.preventDefault();
    this.viewer.sendInput({ event: "key", key: event.key, code: event.code, down: event.type === "keydown", modifiers: modifierMask(event) });
  };

  onStorageChanged = async changes => {
    if (changes.session && changes.session.newValue) {
      this.session = changes.session.newValue;
      this.renderSession();
    }

    if (changes.log) {
      await this.renderLog();
    }
  };
}

const appPage = new AppPage();
window.__vimirrorViewer = appPage.viewer;
appPage.init().catch(error => appPage.errorAlert.show(error.message));
