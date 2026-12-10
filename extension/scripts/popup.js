import { loadSession, loadWasm, sendMessage } from "./common.js";

const $ = window.jQuery;
let session = { role: "idle", status: "idle" };

function statusLabel() {
  const labels = { idle: "Idle", waiting: "Waiting for viewer", "awaiting-approval": "Approval needed", connecting: "Connecting", live: "Live", reconnecting: "Reconnecting", error: "Error" };
  return labels[session.status] ? labels[session.status] : session.status;
}

function render() {
  $("#status-text").text(statusLabel());
  $("#status-pill").attr("class", `status-pill status-${session.status}`);
  $("#room-box").toggleClass("d-none", !session.room);
  $("#room-code").text(session.room ? session.room : "----");
  $("#share").toggleClass("d-none", session.role === "host");
  $("#stop").toggleClass("d-none", session.role !== "host");
  $("#approval-box").toggleClass("d-none", session.status !== "awaiting-approval");
  $("#approval-text").text(session.peerName ? `${session.peerName} wants to watch this tab.` : "A viewer wants to watch this tab.");
  $("#control-toggle").prop("checked", session.controlEnabled !== false);
}

function showError(error) {
  $("#error").removeClass("d-none").text(error);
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

$("#share").on("click", async () => {
  $("#error").addClass("d-none");
  const wasm = await loadWasm();
  const entropy = new Uint8Array(16);
  crypto.getRandomValues(entropy);
  const response = await sendMessage({ type: "start-host", tabId: await activeTabId(), room: wasm.generate_room_code(entropy) });

  if (!response.ok) {
    showError(response.error);
    return;
  }

  session = response.session;
  render();
});

$("#stop").on("click", async () => {
  const response = await sendMessage({ type: "stop-host" });
  session = response.session;
  render();
});

$("#approve").on("click", async () => {
  await sendMessage({ type: "approve-viewer" });
});

$("#reject").on("click", async () => {
  await sendMessage({ type: "reject-viewer" });
});

$("#control-toggle").on("change", async event => {
  await sendMessage({ type: "set-control", enabled: event.target.checked });
});

$("#copy-room").on("click", async () => {
  await navigator.clipboard.writeText(session.room);
  $("#copy-room").text("Copied");
});

$("#open-app").on("click", async () => {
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
