import { DEFAULT_SETTINGS, loadSession, loadSettings } from "./common.js";
import { clipboardText, validateServerUrl } from "./core.js";
import { checkViMirrorServer, mouseButtonName, mouseButtonsMask, virtualKeyCode } from "./protocol.js";

let session = { role: "idle", status: "idle" };
let debuggerAttached = false;
let viewport = { width: 1280, height: 720 };

async function setSession(next) {
  session = { ...session, ...next, updatedAt: Date.now() };
  await chrome.storage.session.set({ session });
  await chrome.action.setBadgeText({ text: session.status === "live" ? "LIVE" : session.status === "waiting" || session.status === "awaiting-approval" ? "WAIT" : "" });
  await chrome.action.setBadgeBackgroundColor({ color: session.status === "live" ? "#198754" : "#0d6efd" });

  return session;
}

async function logEvent(message) {
  const stored = await chrome.storage.session.get("log");
  const log = stored.log ? stored.log : [];
  log.push({ at: Date.now(), message });
  await chrome.storage.session.set({ log: log.slice(-80) });
}

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });

  if (contexts.length > 0) {
    return;
  }

  await chrome.offscreen.createDocument({ url: "pages/offscreen.html", reasons: ["USER_MEDIA"], justification: "Capture the shared tab and run the WebRTC host session." });
}

async function closeOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });

  if (contexts.length > 0) {
    await chrome.offscreen.closeDocument();
  }
}

async function measureViewport(tabId) {
  const results = await chrome.scripting.executeScript({ target: { tabId }, func: () => ({ width: window.innerWidth, height: window.innerHeight }) });
  viewport = results[0].result;

  return viewport;
}

async function showOverlay(tabId, controlEnabled) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: enabled => {
      document.getElementById("vimirror-indicator")?.remove();
      const bar = document.createElement("div");
      bar.id = "vimirror-indicator";
      bar.textContent = enabled ? "ViMirror is sharing this tab - remote control on" : "ViMirror is sharing this tab - view only";
      bar.style.cssText = "position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:2147483647;background:#2b2140;color:#fff;padding:7px 14px;border-radius:999px;font:13px system-ui;box-shadow:0 4px 18px rgba(0,0,0,.28);pointer-events:none";
      document.documentElement.appendChild(bar);
    },
    args: [controlEnabled]
  });
}

async function hideOverlay(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: () => document.getElementById("vimirror-indicator")?.remove() });
  } catch {
    return;
  }
}

async function attachDebugger(tabId) {
  if (debuggerAttached) {
    return;
  }

  await chrome.debugger.attach({ tabId }, "1.3");
  debuggerAttached = true;
}

async function detachDebugger(tabId) {
  if (!debuggerAttached || !tabId) {
    return;
  }

  debuggerAttached = false;

  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    return;
  }
}

async function startHost(tabId, room) {
  const settings = await loadSettings();

  if (!validateServerUrl(settings.serverUrl)) {
    throw new Error(`Server URL is invalid: ${settings.serverUrl}. Copy the exact ws:// address shown in the ViMirror app.`);
  }

  await checkViMirrorServer(settings.serverUrl);
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });

  await measureViewport(tabId);
  await ensureOffscreen();
  await setSession({ role: "host", status: "waiting", room, tabId, peerName: "", controlEnabled: settings.controlEnabled, quality: settings.quality, startedAt: Date.now() });
  await showOverlay(tabId, settings.controlEnabled);
  await chrome.runtime.sendMessage({ type: "offscreen-start-host", streamId, room, settings, viewport });
  await logEvent(`Sharing started, room ${room}`);

  return session;
}

async function stopHost(reason) {
  const tabId = session.tabId;

  try {
    await chrome.runtime.sendMessage({ type: "offscreen-stop-host", reason });
  } catch {
    await closeOffscreen();
  }

  await detachDebugger(tabId);

  if (tabId) {
    await hideOverlay(tabId);
  }

  await setSession({ role: "idle", status: "idle", room: "", peerName: "", tabId: null, stats: null });
  await logEvent(reason ? `Sharing stopped: ${reason}` : "Sharing stopped");

  return session;
}

async function readHostSelection(cut) {
  const results = await chrome.scripting.executeScript({
    target: { tabId: session.tabId },
    func: shouldCut => {
      const active = document.activeElement;
      const editable = active && (active.tagName === "TEXTAREA" || (active.tagName === "INPUT" && typeof active.selectionStart === "number"));
      const text = editable && active.selectionStart !== active.selectionEnd ? active.value.slice(active.selectionStart, active.selectionEnd) : String(window.getSelection());

      if (shouldCut && text) {
        document.execCommand("delete");
      }

      return text;
    },
    args: [cut]
  });

  return clipboardText(results[0].result);
}

async function dispatchClipboard(event) {
  const target = { tabId: session.tabId };

  if (event.action === "paste") {
    await attachDebugger(session.tabId);
    await chrome.debugger.sendCommand(target, "Input.insertText", { text: clipboardText(event.text) });
    return { ok: true, clipboard: { kind: "clipboard", action: "paste-result", ok: true } };
  }

  if (event.action === "copy" || event.action === "cut") {
    const text = await readHostSelection(event.action === "cut");
    return { ok: true, clipboard: { kind: "clipboard", action: "copy-result", text } };
  }

  return { ok: false, error: "unknown clipboard action" };
}

async function dispatchInput(event) {
  if (session.role !== "host" || !session.controlEnabled || !session.tabId) {
    return { ok: false, error: "control is disabled" };
  }

  if (event.kind === "clipboard") {
    return dispatchClipboard(event);
  }

  await attachDebugger(session.tabId);
  const target = { tabId: session.tabId };

  if (["click", "dblclick", "mousedown", "mouseup", "move", "wheel"].includes(event.event)) {
    try {
      await measureViewport(session.tabId);
    } catch {
      // Keep the last measured viewport when the tab cannot be scripted.
    }

    const x = Math.min(Math.max(event.x, 0), 1) * viewport.width;
    const y = Math.min(Math.max(event.y, 0), 1) * viewport.height;

    if (event.event === "move") {
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons: mouseButtonsMask(event.buttons) });
    } else if (event.event === "wheel") {
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: event.deltaX, deltaY: event.deltaY });
    } else if (event.event === "mousedown" || event.event === "mouseup") {
      const type = event.event === "mousedown" ? "mousePressed" : "mouseReleased";
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type, x, y, button: mouseButtonName(event.button), buttons: mouseButtonsMask(event.buttons), clickCount: 1 });
    } else {
      const button = mouseButtonName(event.button);
      const clickCount = event.event === "dblclick" ? 2 : 1;
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount });
      await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount });
    }

    return { ok: true };
  }

  if (event.event === "key") {
    const type = event.down ? "keyDown" : "keyUp";
    const params = { type, key: event.key, code: event.code, windowsVirtualKeyCode: virtualKeyCode(event.code, event.key), modifiers: event.modifiers };

    if (event.down && event.key.length === 1 && !(event.modifiers & 2) && !(event.modifiers & 4)) {
      params.text = event.key;
      params.unmodifiedText = event.key;
    }

    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", params);
    return { ok: true };
  }

  return { ok: false, error: "unknown input event" };
}

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get("settings");

  if (!stored.settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const run = async () => {
    if (message.type === "get-session") {
      session = await loadSession();
      return { ok: true, session };
    }

    if (message.type === "start-host") {
      return { ok: true, session: await startHost(message.tabId, message.room) };
    }

    if (message.type === "stop-host") {
      return { ok: true, session: await stopHost(message.reason) };
    }

    if (message.type === "approve-viewer" || message.type === "reject-viewer") {
      await chrome.runtime.sendMessage({ type: `offscreen-${message.type}` });
      return { ok: true };
    }

    if (message.type === "set-control") {
      await setSession({ controlEnabled: message.enabled });

      if (session.tabId) {
        await showOverlay(session.tabId, message.enabled);
      }

      await chrome.runtime.sendMessage({ type: "offscreen-set-control", enabled: message.enabled });
      return { ok: true, session };
    }

    if (message.type === "set-quality") {
      await setSession({ quality: message.quality });
      await chrome.runtime.sendMessage({ type: "offscreen-set-quality", quality: message.quality });
      return { ok: true, session };
    }

    if (message.type === "host-event") {
      await setSession(message.session);
      await logEvent(message.log);

      if (message.session.status === "awaiting-approval") {
        await chrome.notifications.create({ type: "basic", iconUrl: "icons/icon-128.png", title: "ViMirror viewer waiting", message: `${message.session.peerName} wants to watch your shared tab.` });
      }

      return { ok: true };
    }

    if (message.type === "host-input") {
      return dispatchInput(message.event);
    }

    if (message.type === "host-viewport") {
      viewport = message.viewport;
      return { ok: true };
    }

    if (message.type === "open-app") {
      await chrome.tabs.create({ url: chrome.runtime.getURL("pages/app.html") });
      return { ok: true };
    }

    return { ok: false, error: "unknown message" };
  };

  run().then(sendResponse).catch(error => sendResponse({ ok: false, error: String(error.message ? error.message : error) }));
  return true;
});

chrome.tabs.onRemoved.addListener(async tabId => {
  if (session.role === "host" && session.tabId === tabId) {
    await stopHost("shared tab closed");
  }
});

chrome.debugger.onDetach.addListener(source => {
  if (session.tabId === source.tabId) {
    debuggerAttached = false;
  }
});

loadSession().then(loaded => {
  session = loaded;
});
