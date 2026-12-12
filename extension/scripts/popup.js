import { AlertBox, ExtensionStore, StatusBadge } from "./common.js";
import { approvalRequestText, generateRoomCode } from "./core.js";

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
      stop: document.getElementById("stop"),
      controlToggle: document.getElementById("control-toggle"),
      openApp: document.getElementById("open-app"),
      error: document.getElementById("error")
    };
    this.session = { role: "idle", status: "idle" };
    this.previousStatus = "idle";
    this.copyTimer = null;
    this.statusBadge = new StatusBadge(this.refs.statusPill, this.refs.statusText);
    this.errorAlert = new AlertBox(this.refs.error);
  }

  async init() {
    this.bindEvents();
    window.lucide.createIcons();
    const response = await ExtensionStore.sendMessage({ type: "get-session" });
    this.session = this.requireSession(response);
    this.render();

    setInterval(async () => {
      const polled = await ExtensionStore.sendMessage({ type: "get-session" }).catch(() => null);

      if (polled && polled.session) {
        this.session = polled.session;
        this.render();
      }
    }, 5000);
  }

  bindEvents() {
    this.refs.share.addEventListener("click", this.onShareClick);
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
      return `Room ${this.session.room} is not registered yet. ViMirror is reconnecting to the server to re-register the same room. Do not give the code to the viewer until this says Waiting for viewer. Keep this panel open to watch it register.`;
    }

    if (this.session.status === "error") {
      return this.session.error ? this.session.error : "Room registration was lost. Stop sharing and share again.";
    }

    if (this.session.status === "awaiting-approval") {
      return "A viewer is waiting. Approve or Reject below. Nothing is streaming yet.";
    }

    if (this.session.role === "host" && this.session.status === "live") {
      return "Viewer connected. Stop sharing or change remote control here.";
    }

    if (this.session.role === "host") {
      return "Give the room code to the viewer. This panel stays open for Copy code, Stop, and Approve or Reject. The toolbar badge and one notification flag a waiting viewer.";
    }

    return "Mirror this tab to another profile. Click Share, copy the room code here, and give it to the viewer. This panel stays open.";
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
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const capturable = tabs.filter(tab => tab.id && tab.url && !tab.url.startsWith("chrome-extension://") && !tab.url.startsWith("chrome://") && !tab.url.startsWith("about:"));
    const tab = capturable.find(item => item.active) || capturable.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];

    if (!tab) {
      throw new Error("No tab to share. Open the tab you want to share, then click Share in the ViMirror side panel.");
    }

    return tab.id;
  }

  onShareClick = async () => {
    this.errorAlert.clear();
    this.refs.share.disabled = true;

    try {
      const entropy = new Uint8Array(16);
      crypto.getRandomValues(entropy);
      const tabId = await this.activeTabId();
      const current = await chrome.windows.getCurrent();
      const started = ExtensionStore.sendMessage({ type: "start-host", tabId, room: generateRoomCode(entropy) });

      if (chrome.sidePanel && typeof chrome.sidePanel.open === "function") {
        await chrome.sidePanel.open({ windowId: current.id }).catch(() => {});
      }

      const response = await started;

      if (!response.ok) {
        this.errorAlert.show(response.error);
        return;
      }

      this.session = this.requireSession(response);
      this.render();
    } catch (error) {
      this.errorAlert.show(error.message ? error.message : String(error));
    } finally {
      this.refs.share.disabled = false;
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
