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

let wasmModule = null;

export async function loadWasm() {
  if (wasmModule) {
    return wasmModule;
  }

  const module = await import("../wasm/vimirror_core.js");
  await module.default();
  wasmModule = module;

  return wasmModule;
}

export async function loadSettings() {
  const stored = await chrome.storage.local.get("settings");

  if (!stored.settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
    return { ...DEFAULT_SETTINGS };
  }

  return { ...DEFAULT_SETTINGS, ...stored.settings };
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings });
  return settings;
}

export async function loadSession() {
  const stored = await chrome.storage.session.get("session");
  return stored.session ? stored.session : { role: "idle", status: "idle" };
}

export function sendMessage(message) {
  return chrome.runtime.sendMessage(message);
}

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

export function nowTime() {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
