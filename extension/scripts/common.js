export const DEFAULT_SETTINGS = {
  serverUrl: "ws://127.0.0.1:8788",
  displayName: "My profile",
  quality: "balanced",
  captureAudio: false,
  controlEnabled: true,
  autoReconnect: true,
  autoApproveReconnect: true,
  allowRelayFallback: true,
  iceServers: ""
};

export class ExtensionStore {
  static async loadSettings() {
    const stored = await chrome.storage.local.get("settings");

    if (!stored.settings) {
      await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
      return { ...DEFAULT_SETTINGS };
    }

    return { ...DEFAULT_SETTINGS, ...stored.settings };
  }

  static async saveSettings(settings) {
    await chrome.storage.local.set({ settings });
    return settings;
  }

  static async loadSession() {
    const stored = await chrome.storage.session.get("session");
    return stored.session ? stored.session : { role: "idle", status: "idle" };
  }

  static sendMessage(message) {
    return chrome.runtime.sendMessage(message);
  }
}

export const loadSettings = () => ExtensionStore.loadSettings();
export const saveSettings = settings => ExtensionStore.saveSettings(settings);
export const loadSession = () => ExtensionStore.loadSession();
export const sendMessage = message => ExtensionStore.sendMessage(message);

export class StatusBadge {
  static labels = { idle: "Idle", waiting: "Waiting for viewer", "awaiting-approval": "Approval needed", connecting: "Connecting", live: "Live", reconnecting: "Reconnecting", error: "Error", joining: "Joining", "waiting-approval": "Waiting for host approval" };

  constructor(pill, text) {
    this.pill = pill;
    this.text = text;
  }

  render(status) {
    const badge = { live: "text-bg-success", error: "text-bg-danger", waiting: "text-bg-warning", "awaiting-approval": "text-bg-warning", connecting: "text-bg-warning", reconnecting: "text-bg-warning", joining: "text-bg-warning", "waiting-approval": "text-bg-warning" };
    this.pill.dataset.status = status;
    this.pill.className = `badge ${badge[status] ? badge[status] : "text-bg-secondary"}${this.pill.classList.contains("ms-auto") ? " ms-auto" : ""}`;
    this.text.textContent = StatusBadge.labels[status] ? StatusBadge.labels[status] : status;
  }
}

export class AlertBox {
  constructor(element) {
    this.element = element;
    this.hideTimer = null;
  }

  show(message, autoHideMs = 0) {
    clearTimeout(this.hideTimer);
    this.element.textContent = message;
    this.element.classList.remove("d-none");

    if (autoHideMs > 0) {
      this.hideTimer = setTimeout(() => this.element.classList.add("d-none"), autoHideMs);
    }
  }

  clear() {
    clearTimeout(this.hideTimer);
    this.element.textContent = "";
    this.element.classList.add("d-none");
  }
}
