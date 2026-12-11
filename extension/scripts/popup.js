import { AlertBox, ExtensionStore, StatusBadge } from "./common.js";
import { generateRoomCode } from "./core.js";

class PopupPage {
  constructor() {
    this.refs = {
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
    this.statusBadge = new StatusBadge(this.refs.statusPill, this.refs.statusText);
    this.errorAlert = new AlertBox(this.refs.error);
  }

  async init() {
    this.bindEvents();
    window.lucide.createIcons();
    this.session = await ExtensionStore.loadSession();
    this.render();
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

  render() {
    this.statusBadge.render(this.session.status);
    this.refs.roomBox.classList.toggle("d-none", !this.session.room);
    this.refs.roomCode.textContent = this.session.room ? this.session.room : "----";
    this.refs.share.classList.toggle("d-none", this.session.role === "host");
    this.refs.stop.classList.toggle("d-none", this.session.role !== "host");
    this.refs.approvalBox.classList.toggle("d-none", this.session.status !== "awaiting-approval");
    this.refs.approvalText.textContent = this.session.peerName ? `${this.session.peerName} wants to watch this tab.` : "A viewer wants to watch this tab.";
    this.refs.controlToggle.checked = this.session.controlEnabled !== false;
  }

  async activeTabId() {
    const params = new URLSearchParams(location.search);

    if (params.has("tabId")) {
      return Number(params.get("tabId"));
    }

    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0].id;
  }

  onShareClick = async () => {
    this.errorAlert.clear();
    const entropy = new Uint8Array(16);
    crypto.getRandomValues(entropy);
    const response = await ExtensionStore.sendMessage({ type: "start-host", tabId: await this.activeTabId(), room: generateRoomCode(entropy) });

    if (!response.ok) {
      this.errorAlert.show(response.error);
      return;
    }

    this.session = response.session;
    this.render();
  };

  onStopClick = async () => {
    const response = await ExtensionStore.sendMessage({ type: "stop-host" });
    this.session = response.session;
    this.render();
  };

  onApproveClick = async () => {
    await ExtensionStore.sendMessage({ type: "approve-viewer" });
  };

  onRejectClick = async () => {
    await ExtensionStore.sendMessage({ type: "reject-viewer" });
  };

  onControlChange = async event => {
    await ExtensionStore.sendMessage({ type: "set-control", enabled: event.target.checked });
  };

  onCopyRoomClick = async () => {
    await navigator.clipboard.writeText(this.session.room);
    this.refs.copyRoom.textContent = "Copied";
  };

  onOpenAppClick = async () => {
    await ExtensionStore.sendMessage({ type: "open-app" });
    window.close();
  };

  onSessionChanged = changes => {
    if (changes.session) {
      this.session = changes.session.newValue;
      this.render();
    }
  };
}

const popupPage = new PopupPage();
popupPage.init();
