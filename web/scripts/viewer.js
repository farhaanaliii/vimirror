import { checkViMirrorServer, contentRect, formatBitrate, modifierMask, normalizedPoint, signalingUrl } from "./protocol.js";
import { WAITING_APPROVAL_TEXT, clipboardText, isTerminalJoinError, joinErrorText, normalizeRoomCode, reconnectDelayMs, ROOM_CODE_FORMAT_ERROR, sanitizeDisplayName, validateRoomCode, validateServerUrl, wheelDelta } from "./core.js";

const STATUS_LABELS = { idle: "Idle", joining: "Joining", "waiting-approval": "Waiting for host approval", connecting: "Connecting", live: "Live", reconnecting: "Reconnecting", error: "Error" };
const SETTINGS_KEY = "vimirror-web-viewer";

class SettingsStore {
  constructor(elements) {
    this.elements = elements;
  }

  read() {
    return {
      serverUrl: this.elements.serverUrl.value.trim(),
      displayName: this.elements.displayName.value.trim(),
      quality: this.elements.quality.value,
      iceServers: this.elements.iceServers.value.trim(),
      autoReconnect: this.elements.autoReconnect.checked,
      allowRelayFallback: this.elements.allowRelayFallback.checked
    };
  }

  save() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.read()));
  }

  load() {
    const stored = localStorage.getItem(SETTINGS_KEY);
    const saved = stored ? JSON.parse(stored) : {};
    this.elements.serverUrl.value = saved.serverUrl ? saved.serverUrl : SettingsStore.defaultServerUrl();
    this.elements.displayName.value = saved.displayName ? saved.displayName : "Web viewer";
    this.elements.quality.value = saved.quality ? saved.quality : "balanced";
    this.elements.iceServers.value = saved.iceServers ? saved.iceServers : "";
    this.elements.autoReconnect.checked = saved.autoReconnect !== false;
    this.elements.allowRelayFallback.checked = saved.allowRelayFallback !== false;
  }

  iceServers() {
    const value = this.read().iceServers;

    if (!value) {
      return [];
    }

    return value.split(",").map(url => ({ urls: url.trim() })).filter(server => server.urls);
  }

  static defaultServerUrl() {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${location.host}`;
  }
}

class RelayPlayback {
  constructor(elements, host) {
    this.elements = elements;
    this.host = host;
    this.active = false;
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.queue = [];
    this.bytes = 0;
    this.objectUrl = "";
    this.mimeType = "";
  }

  start(mimeType) {
    this.host.closePeer();
    this.active = true;
    this.bytes = 0;
    this.mimeType = mimeType;
    this.mediaSource = new MediaSource();
    this.objectUrl = URL.createObjectURL(this.mediaSource);
    this.elements.video.src = this.objectUrl;
    this.mediaSource.addEventListener("sourceopen", this.onSourceOpen, { once: true });
    this.elements.stage.classList.add("has-video");
    this.elements.empty.classList.add("d-none");
    this.host.handleRelayLive();
    this.elements.video.play().catch(() => {});
  }

  append(chunk) {
    this.bytes += chunk.byteLength;
    this.queue.push(chunk);
    this.pump();
  }

  reset() {
    this.active = false;
    this.sourceBuffer = null;
    this.queue = [];

    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = "";
    }

    this.mediaSource = null;
  }

  onSourceOpen = () => {
    this.sourceBuffer = this.mediaSource.addSourceBuffer(this.mimeType);
    this.sourceBuffer.mode = "sequence";
    this.sourceBuffer.addEventListener("updateend", this.pump);
    this.pump();
  };

  pump = () => {
    if (!this.sourceBuffer || this.sourceBuffer.updating || this.queue.length === 0) {
      return;
    }

    try {
      this.sourceBuffer.appendBuffer(this.queue.shift());
    } catch (error) {
      this.host.showError(`Relay playback failed: ${error.message}`);
    }
  };
}

class InputController {
  constructor(elements, host) {
    this.elements = elements;
    this.host = host;
    this.pendingMove = null;
    this.moveFrame = 0;
    this.attach();
  }

  attach() {
    const stage = this.elements.stage;
    stage.addEventListener("contextmenu", this.onContextMenu);
    stage.addEventListener("pointerdown", this.onPointerDown);
    stage.addEventListener("pointerup", this.onPointerUp);
    stage.addEventListener("pointercancel", this.onPointerCancel);
    stage.addEventListener("pointermove", this.onPointerMove);
    stage.addEventListener("wheel", this.onWheel, { passive: false });
    stage.addEventListener("keydown", this.onKey);
    stage.addEventListener("keyup", this.onKey);
  }

  pointerPoint(event) {
    const bounds = this.elements.stage.getBoundingClientRect();
    const video = this.elements.video;
    const rect = contentRect(bounds.width, bounds.height, video.videoWidth, video.videoHeight);
    return normalizedPoint(event.clientX - bounds.left, event.clientY - bounds.top, rect);
  }

  static clipboardShortcut(event) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) {
      return "";
    }

    const key = event.key.toLowerCase();
    return key === "v" || key === "c" || key === "x" ? key : "";
  }

  onContextMenu = event => {
    event.preventDefault();
  };

  onPointerDown = event => {
    if (!this.host.isLive() || event.button > 2) {
      return;
    }

    event.preventDefault();
    this.elements.stage.focus();

    try {
      this.elements.stage.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best effort, input still sends without it.
    }

    const point = this.pointerPoint(event);

    if (point) {
      this.host.sendInput({ event: "mousedown", x: point.x, y: point.y, button: event.button, buttons: event.buttons });
    }
  };

  onPointerUp = event => {
    if (!this.host.isLive() || event.button > 2) {
      return;
    }

    event.preventDefault();
    const point = this.pointerPoint(event);

    if (point) {
      this.host.sendInput({ event: "mouseup", x: point.x, y: point.y, button: event.button, buttons: event.buttons });
    }
  };

  onPointerCancel = event => {
    if (!this.host.isLive()) {
      return;
    }

    const point = this.pointerPoint(event);

    if (point) {
      this.host.sendInput({ event: "mouseup", x: point.x, y: point.y, button: 0, buttons: 0 });
    }
  };

  onPointerMove = event => {
    if (!this.host.isLive()) {
      return;
    }

    this.pendingMove = event;

    if (this.moveFrame) {
      return;
    }

    this.moveFrame = requestAnimationFrame(this.flushMove);
  };

  flushMove = () => {
    this.moveFrame = 0;
    const point = this.pointerPoint(this.pendingMove);

    if (point) {
      this.host.sendInput({ event: "move", x: point.x, y: point.y, buttons: this.pendingMove.buttons });
    }
  };

  onWheel = event => {
    if (!this.host.isLive()) {
      return;
    }

    event.preventDefault();
    const point = this.pointerPoint(event);

    if (point) {
      const pageSize = this.elements.stage.clientHeight;
      const deltaX = wheelDelta(event.deltaX, event.deltaMode, pageSize);
      const deltaY = wheelDelta(event.deltaY, event.deltaMode, pageSize);
      this.host.sendInput({ event: "wheel", x: point.x, y: point.y, deltaX, deltaY });
    }
  };

  onKey = event => {
    if (!this.host.isLive()) {
      return;
    }

    const shortcut = InputController.clipboardShortcut(event);

    if (shortcut) {
      event.preventDefault();

      if (event.type === "keydown" && !event.repeat) {
        if (shortcut === "v") {
          this.host.pasteToHost();
        } else {
          this.host.sendClipboard(shortcut === "x" ? "cut" : "copy");
        }
      }

      return;
    }

    if (event.key === "Escape" && document.fullscreenElement) {
      return;
    }

    event.preventDefault();
    this.host.sendInput({ event: "key", key: event.key, code: event.code, down: event.type === "keydown", modifiers: modifierMask(event) });
  };
}

class ViewerApp {
  constructor() {
    this.elements = {
      app: document.getElementById("app"),
      stage: document.getElementById("viewer-stage"),
      video: document.getElementById("viewer-video"),
      empty: document.getElementById("viewer-empty"),
      emptyText: document.getElementById("viewer-empty-text"),
      topbar: document.getElementById("topbar"),
      statusPill: document.getElementById("status-pill"),
      statusText: document.getElementById("status-text"),
      controlState: document.getElementById("control-state"),
      stats: document.getElementById("stats"),
      latency: document.getElementById("latency"),
      togglePanel: document.getElementById("toggle-panel"),
      collapseControls: document.getElementById("collapse-controls"),
      error: document.getElementById("error"),
      notice: document.getElementById("notice"),
      joinPanel: document.getElementById("join-panel"),
      joinCode: document.getElementById("join-code"),
      displayName: document.getElementById("display-name"),
      join: document.getElementById("join"),
      leave: document.getElementById("leave"),
      reconnect: document.getElementById("reconnect"),
      serverUrl: document.getElementById("server-url"),
      iceServers: document.getElementById("ice-servers"),
      autoReconnect: document.getElementById("auto-reconnect"),
      allowRelayFallback: document.getElementById("allow-relay-fallback"),
      clipboardPanel: document.getElementById("clipboard-panel"),
      closeClipboard: document.getElementById("close-clipboard"),
      clipboardText: document.getElementById("clipboard-text"),
      clipboardSend: document.getElementById("clipboard-send"),
      clipboardCopyLocal: document.getElementById("clipboard-copy-local"),
      toolbar: document.getElementById("toolbar"),
      quality: document.getElementById("viewer-quality"),
      pasteHost: document.getElementById("paste-host"),
      copyHost: document.getElementById("copy-host"),
      toggleClipboard: document.getElementById("toggle-clipboard"),
      mute: document.getElementById("mute"),
      snapshot: document.getElementById("snapshot"),
      fullscreen: document.getElementById("fullscreen"),
      showControls: document.getElementById("show-controls")
    };
    this.socket = null;
    this.peer = null;
    this.channel = null;
    this.room = "";
    this.status = "idle";
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.joinedRoom = false;
    this.approvedOnce = false;
    this.statsTimer = null;
    this.lastBytes = 0;
    this.lastStatsAt = 0;
    this.pingTimer = null;
    this.joinName = "Web viewer";
    this.noticeTimer = null;
    this.chromeIdleTimer = null;
    this.settings = new SettingsStore(this.elements);
    this.relay = new RelayPlayback(this.elements, this);
    this.input = new InputController(this.elements, this);
  }

  async init() {
    this.bindUi();
    this.settings.load();
    this.setStatus("idle");
    window.lucide.createIcons();
    const params = new URLSearchParams(location.search);

    if (params.has("room")) {
      this.elements.joinCode.value = params.get("room");
    }

    if (params.has("name")) {
      this.elements.displayName.value = params.get("name");
    }

    if (params.has("server")) {
      this.elements.serverUrl.value = params.get("server");
    }

    if (params.get("autojoin") === "1" && params.has("room")) {
      await this.join(params.get("room"));
    }
  }

  bindUi() {
    this.elements.join.addEventListener("click", this.onJoinClick);
    this.elements.joinCode.addEventListener("keydown", this.onJoinCodeKey);
    this.elements.leave.addEventListener("click", this.onLeaveClick);
    this.elements.reconnect.addEventListener("click", this.onReconnectClick);
    this.elements.quality.addEventListener("change", this.onQualityChange);
    this.elements.togglePanel.addEventListener("click", this.onTogglePanel);
    this.elements.collapseControls.addEventListener("click", this.onCollapseControls);
    this.elements.showControls.addEventListener("click", this.onShowControls);
    this.elements.toggleClipboard.addEventListener("click", this.onToggleClipboard);
    this.elements.closeClipboard.addEventListener("click", this.onCloseClipboard);
    this.elements.pasteHost.addEventListener("click", this.onPasteHost);
    this.elements.copyHost.addEventListener("click", this.onCopyHost);
    this.elements.clipboardSend.addEventListener("click", this.onClipboardSend);
    this.elements.clipboardCopyLocal.addEventListener("click", this.onClipboardCopyLocal);
    this.elements.fullscreen.addEventListener("click", this.onFullscreenClick);
    this.elements.mute.addEventListener("click", this.onMuteClick);
    this.elements.snapshot.addEventListener("click", this.onSnapshotClick);
    document.addEventListener("fullscreenchange", this.onFullscreenChange);
    document.addEventListener("mousemove", this.onMouseMove);
  }

  isLive() {
    return this.status === "live";
  }

  showError(error) {
    this.elements.error.classList.remove("d-none");
    this.elements.error.textContent = error;
  }

  showNotice(text) {
    this.elements.notice.classList.remove("d-none");
    this.elements.notice.textContent = text;
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(this.hideNotice, 4000);
  }

  clearError() {
    this.elements.error.classList.add("d-none");
    this.elements.error.textContent = "";
  }

  hideNotice = () => {
    this.elements.notice.classList.add("d-none");
  };

  setStatus(status, emptyText) {
    this.status = status;
    this.elements.statusText.textContent = STATUS_LABELS[status] ? STATUS_LABELS[status] : status;
    const badge = { live: "text-bg-success", error: "text-bg-danger", joining: "text-bg-warning", connecting: "text-bg-warning", "waiting-approval": "text-bg-warning", reconnecting: "text-bg-warning" };
    this.elements.statusPill.className = `badge ${badge[status] ? badge[status] : "text-bg-secondary"}`;

    if (emptyText) {
      this.elements.emptyText.textContent = emptyText;
    }

    this.elements.join.classList.toggle("d-none", status !== "idle");
    this.elements.leave.classList.toggle("d-none", status === "idle");
    this.elements.reconnect.classList.toggle("d-none", status !== "error");
    this.elements.joinPanel.classList.toggle("d-none", status !== "idle" && status !== "error");
  }

  updateControlState(enabled) {
    this.elements.controlState.textContent = enabled ? "Control allowed" : "View only";
    this.elements.controlState.className = enabled ? "badge text-bg-success" : "badge text-bg-secondary";
  }

  updateLatency(at) {
    this.elements.latency.textContent = `${Date.now() - at} ms control latency`;
  }

  handleRelayLive() {
    this.setStatus("live");
    this.startStats();
  }

  async join(room) {
    this.clearError();
    this.settings.save();
    const normalized = normalizeRoomCode(room);

    if (!validateRoomCode(normalized)) {
      throw new Error(ROOM_CODE_FORMAT_ERROR);
    }

    const current = this.settings.read();

    if (!validateServerUrl(current.serverUrl)) {
      throw new Error(`Server URL is invalid: ${current.serverUrl}. Copy the exact ws:// address shown in the ViMirror app.`);
    }

    await checkViMirrorServer(current.serverUrl);

    this.joinName = sanitizeDisplayName(current.displayName) || "Web viewer";
    this.room = normalized;
    this.joinedRoom = false;
    this.setStatus("joining", "Connecting to the ViMirror server...");
    this.socket = new WebSocket(signalingUrl(current.serverUrl, normalized, "viewer", this.joinName));
    this.socket.binaryType = "arraybuffer";
    this.socket.addEventListener("open", this.onSocketOpen);
    this.socket.addEventListener("message", this.onSocketMessage);
    this.socket.addEventListener("close", this.onSocketClose);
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
    this.approvedOnce = false;
    this.setStatus("idle", "Enter a room code to watch a mirrored tab.");
  }

  closeRoom() {
    clearTimeout(this.reconnectTimer);
    this.closePeer();
    this.room = "";
    this.joinedRoom = false;
    this.approvedOnce = false;

    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.close();
    }

    this.setStatus("idle", "Host stopped sharing and the room was closed. Ask the host to share again, then enter the new room code.");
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

    this.elements.video.srcObject = null;
    this.elements.video.removeAttribute("src");
    this.relay.reset();
    this.elements.stage.classList.remove("has-video");
    this.elements.empty.classList.remove("d-none");
  }

  sendSignal(data) {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: "signal", data }));
    }
  }

  sendToHost(data) {
    if (this.channel && this.channel.readyState === "open") {
      this.channel.send(JSON.stringify(data));
      return true;
    }

    if (this.relay.active) {
      this.sendSignal(data);
      return true;
    }

    return false;
  }

  sendInput(event) {
    this.sendToHost({ kind: "input", ...event });
  }

  sendClipboard(action, text) {
    if (!this.isLive()) {
      this.showError("Join a live mirror first.");
      return false;
    }

    const sent = this.sendToHost(text === undefined ? { kind: "clipboard", action } : { kind: "clipboard", action, text: clipboardText(text) });

    if (!sent) {
      this.showError("Control channel is not connected yet.");
    }

    return sent;
  }

  async pasteToHost() {
    try {
      const text = await navigator.clipboard.readText();

      if (!text) {
        this.showNotice("Your clipboard is empty.");
        return;
      }

      this.sendClipboard("paste", text);
    } catch {
      this.elements.clipboardPanel.classList.remove("d-none");
      this.elements.clipboardText.focus();
      this.showNotice("Browser blocked clipboard read. Paste into the clipboard box, then Send to host.");
    }
  }

  async handleClipboardResult(message) {
    if (message.action === "paste-result") {
      this.showNotice("Pasted to host.");
      return;
    }

    if (message.action !== "copy-result") {
      return;
    }

    this.elements.clipboardText.value = message.text;

    if (!message.text) {
      this.showNotice("Host selection is empty. Select text in the mirror first.");
      return;
    }

    try {
      await navigator.clipboard.writeText(message.text);
      this.showNotice("Host selection copied to your clipboard.");
    } catch {
      this.elements.clipboardPanel.classList.remove("d-none");
      this.showNotice("Browser blocked clipboard write. Copy the text from the clipboard box.");
    }
  }

  startStats() {
    clearInterval(this.statsTimer);
    this.lastBytes = 0;
    this.lastStatsAt = Date.now();
    this.statsTimer = setInterval(this.updateStats, 2000);
  }

  updateStats = async () => {
    let bytes = this.relay.bytes;
    let fps = 0;
    let rtt = 0;

    if (this.peer && !this.relay.active) {
      const stats = await this.peer.getStats();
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
    const bitrate = this.lastBytes && now > this.lastStatsAt ? (bytes - this.lastBytes) * 8 * 1000 / (now - this.lastStatsAt) : 0;
    this.lastBytes = bytes;
    this.lastStatsAt = now;
    const parts = [];

    if (this.elements.video.videoWidth) {
      parts.push(`${this.elements.video.videoWidth}x${this.elements.video.videoHeight}`);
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

    if (this.relay.active) {
      parts.push("server relay");
    }

    this.elements.stats.textContent = parts.join(" - ");
  };

  async handleOffer(sdp) {
    this.closePeer();
    this.peer = new RTCPeerConnection({ iceServers: this.settings.iceServers() });
    this.peer.addEventListener("track", this.onPeerTrack);
    this.peer.addEventListener("datachannel", this.onPeerDataChannel);
    this.peer.addEventListener("icecandidate", this.onPeerIceCandidate);
    this.peer.addEventListener("connectionstatechange", this.onPeerConnectionState);
    await this.peer.setRemoteDescription({ type: "offer", sdp });
    const answer = await this.peer.createAnswer();
    await this.peer.setLocalDescription(answer);
    this.sendSignal({ kind: "answer", sdp: answer.sdp });
    setTimeout(this.checkRelayFallback, 8000);
  }

  checkRelayFallback = () => {
    if (this.peer && this.peer.connectionState !== "connected" && this.settings.read().allowRelayFallback && !this.relay.active) {
      this.setStatus("connecting", "Peer to peer is blocked, relaying through the server...");
      this.sendSignal({ kind: "relay-request" });
    }
  };

  onPeerTrack = event => {
    this.elements.video.srcObject = event.streams[0];
    this.elements.stage.classList.add("has-video");
    this.elements.empty.classList.add("d-none");
    this.setStatus("live");
    this.startStats();
  };

  onPeerDataChannel = event => {
    this.channel = event.channel;
    this.channel.addEventListener("message", this.onChannelMessage);
    this.channel.addEventListener("open", this.onChannelOpen);
  };

  onChannelMessage = event => {
    const message = JSON.parse(event.data);

    if (message.kind === "control-state") {
      this.updateControlState(message.enabled);
    } else if (message.kind === "pong") {
      this.updateLatency(message.at);
    } else if (message.kind === "clipboard") {
      this.handleClipboardResult(message);
    }
  };

  onChannelOpen = () => {
    this.channel.send(JSON.stringify({ kind: "quality", preset: this.elements.quality.value }));
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(this.sendPing, 3000);
  };

  sendPing = () => {
    if (this.channel && this.channel.readyState === "open") {
      this.channel.send(JSON.stringify({ kind: "ping", at: Date.now() }));
    }
  };

  onPeerIceCandidate = event => {
    if (event.candidate) {
      this.sendSignal({ kind: "ice", candidate: event.candidate.toJSON() });
    }
  };

  onPeerConnectionState = () => {
    if (this.peer && this.peer.connectionState === "failed") {
      this.setStatus("error", "Connection failed. Reconnect or ask the host to share again.");
    }
  };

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
    this.showError(message);
  }

  onSocketOpen = () => {
    this.setStatus("joining", "Connected to the ViMirror server, checking room registration...");
  };

  onSocketMessage = async event => {
    if (event.data instanceof ArrayBuffer) {
      this.relay.append(event.data);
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
      this.setStatus(this.approvedOnce ? "connecting" : "waiting-approval", this.approvedOnce ? "Reconnected. Restoring the approved mirror..." : WAITING_APPROVAL_TEXT);
      this.sendSignal({ kind: "join-request", name: this.joinName });
    } else if (message.type === "peer-joined") {
      this.sendSignal({ kind: "join-request", name: this.joinName });
    } else if (message.type === "room-closed" || message.type === "peer-left") {
      this.closeRoom();
    } else if (message.type === "error") {
      if (isTerminalJoinError(message)) {
        this.failJoin(joinErrorText(message), message.code === "room_full" || message.message === "room is full" ? "That room already has a viewer." : "Room not found. Ask the host to check the room code in their ViMirror side panel and the server URL, or share again.");
        return;
      }

      this.setStatus("error", message.message);
      this.showError(message.message);
    } else if (message.type === "signal") {
      await this.handleSignal(message.data);
    }
  };

  async handleSignal(data) {
    if (data.kind === "join-approved") {
      this.approvedOnce = true;
      this.setStatus("connecting", "Approved. Connecting video...");
    } else if (data.kind === "join-rejected") {
      this.leave();
      this.showError("The host rejected the join request. If this was a mistake, join again and ask the host to click Approve in the ViMirror side panel or notification.");
    } else if (data.kind === "relay-start") {
      this.relay.start(data.mimeType);
    } else if (data.kind === "control-state") {
      this.updateControlState(data.enabled);
    } else if (data.kind === "pong") {
      this.updateLatency(data.at);
    } else if (data.kind === "clipboard") {
      await this.handleClipboardResult(data);
    } else if (data.kind === "offer") {
      await this.handleOffer(data.sdp);
    } else if (data.kind === "ice" && this.peer) {
      await this.peer.addIceCandidate(data.candidate);
    } else if (data.kind === "bye") {
      this.closeRoom();
    }
  }

  onSocketClose = event => {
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
    this.closePeer();

    if (!this.settings.read().autoReconnect) {
      this.setStatus("error", "Server connection lost.");
      return;
    }

    this.reconnectAttempt += 1;
    const delay = reconnectDelayMs(this.reconnectAttempt);
    this.setStatus("reconnecting", `Server connection lost, retrying in ${Math.round(delay / 1000)}s...`);
    this.reconnectTimer = setTimeout(this.onReconnectTimer, delay);
  };

  onReconnectTimer = () => {
    this.join(this.room).catch(error => {
      this.reconnectAttempt += 1;
      const delay = reconnectDelayMs(this.reconnectAttempt);
      this.setStatus("reconnecting", `ViMirror server is unreachable. Start the ViMirror app, then this viewer retries in ${Math.round(delay / 1000)}s. ${error.message}`);
      this.reconnectTimer = setTimeout(this.onReconnectTimer, delay);
    });
  };

  onJoinClick = async () => {
    this.reconnectAttempt = 0;
    this.approvedOnce = false;

    try {
      await this.join(this.elements.joinCode.value);
    } catch (error) {
      this.showError(error.message);
      this.setStatus("idle");
    }
  };

  onJoinCodeKey = event => {
    if (event.key === "Enter") {
      this.elements.join.click();
    }
  };

  onLeaveClick = () => {
    this.leave();
  };

  onReconnectClick = async () => {
    const room = this.room ? this.room : this.elements.joinCode.value;
    this.leave();

    try {
      await this.join(room);
    } catch (error) {
      this.showError(error.message);
      this.setStatus("idle");
    }
  };

  onQualityChange = event => {
    this.settings.save();

    if (this.channel && this.channel.readyState === "open") {
      this.channel.send(JSON.stringify({ kind: "quality", preset: event.target.value }));
    } else if (this.relay.active) {
      this.sendSignal({ kind: "quality", preset: event.target.value });
    }
  };

  onTogglePanel = () => {
    this.elements.joinPanel.classList.toggle("d-none");
  };

  onCollapseControls = () => {
    document.body.classList.add("controls-hidden");
    this.elements.showControls.classList.remove("d-none");
  };

  onShowControls = () => {
    document.body.classList.remove("controls-hidden");
    this.elements.showControls.classList.add("d-none");
  };

  onToggleClipboard = () => {
    this.elements.clipboardPanel.classList.toggle("d-none");
  };

  onCloseClipboard = () => {
    this.elements.clipboardPanel.classList.add("d-none");
  };

  onPasteHost = () => {
    this.pasteToHost();
  };

  onCopyHost = () => {
    this.sendClipboard("copy");
  };

  onClipboardSend = () => {
    const text = this.elements.clipboardText.value;

    if (!text) {
      this.showNotice("Clipboard box is empty.");
      return;
    }

    if (this.sendClipboard("paste", text)) {
      this.elements.clipboardPanel.classList.add("d-none");
      this.elements.stage.focus();
    }
  };

  onClipboardCopyLocal = async () => {
    try {
      await navigator.clipboard.writeText(this.elements.clipboardText.value);
      this.showNotice("Copied to your clipboard.");
    } catch {
      this.elements.clipboardText.select();
      this.showNotice("Browser blocked clipboard write. The text is selected, press Ctrl+C.");
    }
  };

  onFullscreenClick = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await this.elements.app.requestFullscreen();
      }
    } catch (error) {
      this.showError(`Fullscreen failed: ${error.message}`);
    }
  };

  onFullscreenChange = () => {
    const active = Boolean(document.fullscreenElement);
    this.elements.fullscreen.innerHTML = active ? '<i data-lucide="minimize"></i>' : '<i data-lucide="maximize"></i>';
    this.elements.fullscreen.title = active ? "Exit fullscreen" : "Fullscreen";
    this.elements.fullscreen.setAttribute("aria-label", active ? "Exit fullscreen" : "Fullscreen");
    this.showChrome();
    window.lucide.createIcons();
  };

  onMouseMove = () => {
    this.showChrome();
    clearTimeout(this.chromeIdleTimer);

    if (document.fullscreenElement) {
      this.chromeIdleTimer = setTimeout(this.hideChrome, 2500);
    }
  };

  showChrome() {
    this.elements.topbar.classList.remove("opacity-0", "pe-none");
    this.elements.toolbar.classList.remove("opacity-0", "pe-none");
  }

  hideChrome = () => {
    this.elements.topbar.classList.add("opacity-0", "pe-none");
    this.elements.toolbar.classList.add("opacity-0", "pe-none");
  };

  onMuteClick = () => {
    const video = this.elements.video;
    video.muted = !video.muted;
    this.elements.mute.innerHTML = video.muted ? '<i data-lucide="volume-x"></i>' : '<i data-lucide="volume-2"></i>';
    this.elements.mute.title = video.muted ? "Unmute" : "Mute";
    this.elements.mute.setAttribute("aria-label", video.muted ? "Unmute" : "Mute");
    window.lucide.createIcons();
  };

  onSnapshotClick = () => {
    const video = this.elements.video;

    if (!video.videoWidth) {
      this.showError("No video to snapshot yet.");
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
  };
}

const app = new ViewerApp();
window.__vimirrorViewer = app;
app.init().catch(error => app.showError(error.message));
