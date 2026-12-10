import { loadSession, sendMessage } from "./common.js";
import { generateRoomCode } from "./core.js";

const el = id => document.getElementById(id);
let session = { role: "idle", status: "idle" };

function statusLabel() {
  const labels = { idle: "Idle", waiting: "Waiting for viewer", "awaiting-approval": "Approval needed", connecting: "Connecting", live: "Live", reconnecting: "Reconnecting", error: "Error" };
  return labels[session.status] ? labels[session.status] : session.status;
}

function render() {
  el("status-text").textContent = statusLabel();
  el("status-pill").className = `status-pill status-${session.status}`;
  el("room-box").classList.toggle("d-none", !session.room);
  el("room-code").textContent = session.room ? session.room : "----";
  el("share").classList.toggle("d-none", session.role === "host");
  el("stop").classList.toggle("d-none", session.role !== "host");
  el("approval-box").classList.toggle("d-none", session.status !== "awaiting-approval");
  el("approval-text").textContent = session.peerName ? `${session.peerName} wants to watch this tab.` : "A viewer wants to watch this tab.";
  el("control-toggle").checked = session.controlEnabled !== false;
}

function showError(error) {
  el("error").classList.remove("d-none"); el("error").textContent = error;
}

async function refresh() {
  session = await loadSession();
  render();
}

async function activeTabId() {
  const params = new URLSearchParams(location.search);

  if (params.has("tabId")) {
    return Number(params.get("tabId"));
  }

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0].id;
}

el("share").addEventListener("click", async () => {
  el("error").classList.add("d-none");
  const entropy = new Uint8Array(16);
  crypto.getRandomValues(entropy);
  const response = await sendMessage({ type: "start-host", tabId: await activeTabId(), room: generateRoomCode(entropy) });

  if (!response.ok) {
    showError(response.error);
    return;
  }

  session = response.session;
  render();
});

el("stop").addEventListener("click", async () => {
  const response = await sendMessage({ type: "stop-host" });
  session = response.session;
  render();
});

el("approve").addEventListener("click", async () => {
  await sendMessage({ type: "approve-viewer" });
});

el("reject").addEventListener("click", async () => {
  await sendMessage({ type: "reject-viewer" });
});

el("control-toggle").addEventListener("change", async event => {
  await sendMessage({ type: "set-control", enabled: event.target.checked });
});

el("copy-room").addEventListener("click", async () => {
  await navigator.clipboard.writeText(session.room);
  el("copy-room").textContent = "Copied";
});

el("open-app").addEventListener("click", async () => {
  await sendMessage({ type: "open-app" });
  window.close();
});

chrome.storage.session.onChanged.addListener(changes => {
  if (changes.session) {
    session = changes.session.newValue;
    render();
  }
});

window.lucide.createIcons();
refresh();
