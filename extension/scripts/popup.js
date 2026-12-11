import { AlertBox, ExtensionStore, StatusBadge } from "./common.js";
import { approvalRequestText, generateRoomCode, isHostWindowMode } from "./core.js";

class PopupPage {
  constructor() {
    this.refs = {
      hostHint: document.getElementById("host-hint"),
      statusPill: document.getElementById("status-pill"),
      statusText: document.getElementById("status-text"),
      roomBox: document.getElementById("room-box"),
      roomCode: document.getElementById("room-code"),
      copyRoom: document.getElementById("copy-room"),
      approvalBox: document.getElementById("approval-box"),
      approvalText: document.getElementById("approval-text"),
      approve: document.getElementById("approve"),
      reject: document.getElementById("reject"),
      share: document.getElementById("share"),
      openHost: document.getElementById("open-host"),
      stop: document.getElementById("stop"),
      controlToggle: document.getElementById("control-toggle"),
      openApp: document.getElementById("open-app"),
      error: document.getElementById("error")
    };
    this.session = { role: "idle", status: "idle" };
    this.hostWindow = isHostWindowMode(location.search);
    this.previousStatus = "idle";
    this.copyTimer = null;
    this.statusBadge = new StatusBadge(this.refs.statusPill, this.refs.statusText);
    this.errorAlert = new AlertBox(this.refs.error);

    if (this.hostWindow) {
      document.body.classList.add("host-window");
      document.title = "ViMirror host";
    }
  }

  async init() {
    this.bindEvents();
    window.lucide.createIcons();
    const response = await ExtensionStore.sendMessage({ type: "get-session" });
    this.session = this.requireSession(response);
    this.render();

    if (this.hostWindow) {
      setInterval(async () => {
        const polled = await ExtensionStore.sendMessage({ type: "get-session" }).catch(() => null);

        if (polled && polled.session) {
          this.session = polled.session;
          this.render();
        }
      }, 5000);
    }
  }

  bindEvents() {
    this.refs.share.addEventListener("click", this.onShareClick);
    this.refs.openHost.addEventListener("click", this.onOpenHostClick);
    this.refs.stop.addEventListener("click", this.onStopClick);
    this.refs.approve.addEventListener("click", this.onApproveClick);
    this.refs.reject.addEventListener("click", this.onRejectClick);
    this.refs.controlToggle.addEventListener("change", this.onControlChange);
    this.refs.copyRoom.addEventListener("click", this.onCopyRoomClick);
    this.refs.openApp.addEventListener("click", this.onOpenAppClick);
    chrome.storage.session.onChanged.addListener(this.onSessionChanged);
  }

  hintText() {
    if (this.session.status === "connecting" || this.session.status === "reconnecting") {
      return `Room ${this.session.room} is not registered yet. Keep this window open while ViMirror reconnects to the server and re-registers the same room. Do not give the code to the viewer until this says Waiting for viewer.`;
    }

    if (this.session.status === "error") {
      return this.session.error ? this.session.error : "Room registration was lost. Stop sharing and share again.";
    }

    if (this.session.status === "awaiting-approval") {
      return "A viewer is waiting. Approve or Reject below. Nothing is streaming yet.";
    }

    if (this.session.role === "host" && this.session.status === "live") {
      return "Viewer connected. Keep this window open to stop sharing or change remote control.";
    }

    if (this.session.role === "host") {
      return this.hostWindow ? "Keep this host window open. Give the room code to the viewer. When they join, Approve and Reject appear here and in a notification." : "Sharing is on. The room code and approval buttons stay in the ViMirror host window, not in this popup.";
    }

    return this.hostWindow ? "Sharing stopped. Share the same tab again from here, or close this window." : "Mirror this tab to another profile. Sharing opens a ViMirror host window that stays open, so the room code and Approve button stay reachable.";
  }

  render() {
    const hosting = this.session.role === "host";
    const awaiting = this.session.status === "awaiting-approval";
    this.statusBadge.render(this.session.status);
    this.refs.hostHint.textContent = this.hintText();
    this.refs.roomBox.classList.toggle("d-none", !this.session.room);
    this.refs.roomCode.textContent = this.session.room ? this.session.room : "----";
    this.refs.copyRoom.disabled = this.session.registered !== true;
    this.refs.share.classList.toggle("d-none", hosting);
    this.refs.share.innerHTML = this.hostWindow ? '<i data-lucide="monitor-up"></i> Share the tab again' : '<i data-lucide="monitor-up"></i> Share this tab';
    this.refs.openHost.classList.toggle("d-none", !hosting || this.hostWindow);
    this.refs.openHost.innerHTML = awaiting ? '<i data-lucide="app-window"></i> Open host window to approve' : '<i data-lucide="app-window"></i> Open host window';
    this.refs.stop.classList.toggle("d-none", !hosting);
    this.refs.approvalBox.classList.toggle("d-none", !awaiting);
    this.refs.approvalText.textContent = approvalRequestText(this.session.peerName, this.session.controlEnabled !== false);
    this.refs.approve.disabled = false;
    this.refs.reject.disabled = false;
    this.refs.controlToggle.checked = this.session.controlEnabled !== false;
    this.refs.controlToggle.disabled = !hosting;
    window.lucide.createIcons();

    if (awaiting && this.previousStatus !== "awaiting-approval") {
      this.refs.approvalBox.focus();
    }

    this.previousStatus = this.session.status;
  }

  async activeTabId() {
    const params = new URLSearchParams(location.search);
    const paramTabId = Number(params.get("tabId"));

    if (params.has("tabId") && Number.isInteger(paramTabId) && paramTabId > 0) {
      return paramTabId;
    }

    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tabs.length || !tabs[0].id) {
      throw new Error("No active tab to share. Open the tab you want to share, then click the ViMirror toolbar button there.");
    }

    return tabs[0].id;
  }

  onShareClick = async () => {
    this.errorAlert.clear();
    this.refs.share.disabled = true;

    try {
      const entropy = new Uint8Array(16);
      crypto.getRandomValues(entropy);
      const response = await ExtensionStore.sendMessage({ type: "start-host", tabId: await this.activeTabId(), room: generateRoomCode(entropy) });

      if (!response.ok) {
        this.errorAlert.show(response.error);
        return;
      }

      this.session = this.requireSession(response);
      this.render();

      if (!response.hostWindowOpened && !this.hostWindow) {
        this.errorAlert.show("Sharing started, but the host window could not open. Use Open host window below so the room code and approval buttons stay reachable.");
      }
    } catch (error) {
      this.errorAlert.show(error.message ? error.message : String(error));
    } finally {
      this.refs.share.disabled = false;
    }
  };

  onOpenHostClick = async () => {
    this.errorAlert.clear();

    try {
      const response = await ExtensionStore.sendMessage({ type: "open-host-window", tabId: this.session.tabId });

      if (!response.ok) {
        this.errorAlert.show(response.error);
        return;
      }

      if (!this.hostWindow) {
        window.close();
      }
    } catch (error) {
      this.errorAlert.show(error.message ? error.message : String(error));
    }
  };

  onStopClick = async () => {
    this.errorAlert.clear();

    try {
      const response = await ExtensionStore.sendMessage({ type: "stop-host" });

      if (!response.ok) {
        this.errorAlert.show(response.error);
        return;
      }

      this.session = this.requireSession(response);
      this.render();
    } catch (error) {
      this.errorAlert.show(error.message ? error.message : String(error));
    }
  };

  requireSession(response) {
    if (!response.session || typeof response.session.role !== "string" || typeof response.session.status !== "string") {
      throw new Error("ViMirror background returned no session. Reload the extension and try again.");
    }

    return response.session;
  }

  decide = async type => {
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

  onApproveClick = () => this.decide("approve-viewer");

  onRejectClick = () => this.decide("reject-viewer");

  onControlChange = async event => {
    const response = await ExtensionStore.sendMessage({ type: "set-control", enabled: event.target.checked });

    if (!response.ok) {
      this.errorAlert.show(response.error);
      this.render();
    }
  };

  onCopyRoomClick = async () => {
    try {
      await navigator.clipboard.writeText(this.session.room);
    } catch {
      this.errorAlert.show("Copy failed. Select the room code above and copy it manually.");
      return;
    }

    this.refs.copyRoom.textContent = "Copied";
    clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => {
      this.refs.copyRoom.innerHTML = '<i data-lucide="copy"></i> Copy code';
      window.lucide.createIcons();
    }, 2000);
  };

  onOpenAppClick = async () => {
    await ExtensionStore.sendMessage({ type: "open-app" });

    if (!this.hostWindow) {
      window.close();
    }
  };

  onSessionChanged = changes => {
    if (changes.session && changes.session.newValue) {
      this.session = changes.session.newValue;
      this.render();
    }
  };
}

const popupPage = new PopupPage();
popupPage.init().catch(error => popupPage.errorAlert.show(error.message ? error.message : String(error)));
