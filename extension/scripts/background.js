import { DEFAULT_SETTINGS, loadSession, loadSettings } from "./common.js";
import { APPROVAL_NOTIFICATION_ID, approvalNotification, approvalTransition, badgeForStatus, clipboardText, hostWatchdogAction, hostWindowPath, notificationButtonDecision, validateServerUrl } from "./core.js";
import { checkViMirrorServer, mouseButtonName, mouseButtonsMask, virtualKeyCode } from "./protocol.js";

let session = { role: "idle", status: "idle" };
let debuggerAttached = false;
let viewport = { width: 1280, height: 720 };
let hostWindowOpening = null;
let hostRestarting = null;
let sessionQueue = Promise.resolve();
const HOST_WATCHDOG_ALARM = "vimirror-host-watchdog";
const sessionReady = loadSession().then(loaded => session = loaded);

function setSession(next) {
  const queued = sessionQueue.then(async () => {
    const previousStatus = session.status;
    session = { ...session, ...next, updatedAt: Date.now() };
    await chrome.storage.session.set({ session });
    const badge = badgeForStatus(session.status);
    await chrome.action.setBadgeText({ text: badge.text });
    await chrome.action.setBadgeBackgroundColor({ color: badge.color });
    await chrome.action.setTitle({ title: badge.title });

    if (previousStatus === "awaiting-approval" && session.status !== "awaiting-approval") {
      await chrome.notifications.clear(APPROVAL_NOTIFICATION_ID);
    }

    return session;
  });

  sessionQueue = queued.catch(() => {});
  return queued;
}

async function openHostWindow(tabId) {
  if (hostWindowOpening) {
    return hostWindowOpening;
  }

  hostWindowOpening = (async () => {
    const targetTabId = Number.isInteger(tabId) && tabId > 0 ? tabId : session.tabId;
    const url = chrome.runtime.getURL(hostWindowPath(targetTabId));
    const stored = await chrome.storage.session.get("hostWindowId");

    if (stored.hostWindowId) {
      try {
        const existing = await chrome.windows.get(stored.hostWindowId, { populate: true });
        const existingTab = existing.tabs && existing.tabs.length ? existing.tabs[0] : null;

        if (existingTab && existingTab.url !== url) {
          await chrome.tabs.update(existingTab.id, { url });
        }

        await chrome.windows.update(existing.id, { focused: true, drawAttention: true });
        return existing.id;
      } catch {
        await chrome.storage.session.remove("hostWindowId");
      }
    }

    const created = await chrome.windows.create({ url, type: "popup", width: 400, height: 680, focused: true });
    await chrome.storage.session.set({ hostWindowId: created.id });
    return created.id;
  })();

  try {
    return await hostWindowOpening;
  } finally {
    hostWindowOpening = null;
  }
}

async function notifyApprovalNeeded() {
  try {
    await chrome.notifications.create(APPROVAL_NOTIFICATION_ID, { ...approvalNotification(session.peerName, session.controlEnabled !== false), iconUrl: chrome.runtime.getURL("icons/icon-128.png") });
  } catch (error) {
    await logEvent(`Approval notification failed: ${error.message ? error.message : error}`);
  }

  try {
    await openHostWindow(session.tabId);
  } catch (error) {
    await logEvent(`Host window could not open for approval: ${error.message ? error.message : error}`);
  }
}

async function decideViewer(type) {
  await sessionReady;

  if (session.status !== "awaiting-approval" || session.registered !== true) {
    return { ok: false, error: "No viewer is waiting for approval on a registered room. Check the host window connection state." };
  }

  const response = await chrome.runtime.sendMessage({ type: `offscreen-${type}` });

  if (!response.ok) {
    return response;
  }

  await chrome.notifications.clear(APPROVAL_NOTIFICATION_ID);
  return { ok: true };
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

  await chrome.offscreen.createDocument({ url: "pages/offscreen.html", reasons: ["USER_MEDIA", "DISPLAY_MEDIA"], justification: "Capture the shared tab and run the WebRTC host session." });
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

async function launchHost(tabId, room, settings, extraSession) {
  if (!validateServerUrl(settings.serverUrl)) {
    throw new Error(`Server URL is invalid: ${settings.serverUrl}. Copy the exact ws:// address shown in the ViMirror app.`);
  }

  await checkViMirrorServer(settings.serverUrl);
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });

  await measureViewport(tabId);
  await ensureOffscreen();
  await setSession({ role: "host", status: "connecting", room, tabId, peerName: "", registered: false, serverInstance: "", error: "", controlEnabled: settings.controlEnabled, quality: settings.quality, startedAt: Date.now(), ...extraSession });
  await showOverlay(tabId, settings.controlEnabled);
  const response = await chrome.runtime.sendMessage({ type: "offscreen-start-host", streamId, room, settings, viewport });

  if (!response.ok) {
    throw new Error(response.error);
  }

  await chrome.alarms.create(HOST_WATCHDOG_ALARM, { periodInMinutes: 0.5 });

  return session;
}

async function restartHostSameRoom(reason) {
  if (hostRestarting) {
    return hostRestarting;
  }

  hostRestarting = (async () => {
    const { room, tabId } = session;
    await logEvent(`Host watchdog restarting room ${room}: ${reason}`);

    try {
      await chrome.tabs.get(tabId);
    } catch {
      await setSession({ status: "error", registered: false, error: `Room ${room} is not registered because the shared tab is gone. Share a tab again.` });
      return session;
    }

    const settings = await loadSettings();
    settings.controlEnabled = session.controlEnabled !== false;
    settings.quality = session.quality ? session.quality : settings.quality;

    try {
      await closeOffscreen();
      await launchHost(tabId, room, settings, { lastWatchdogRestartAt: Date.now() });
      await logEvent(`Host watchdog re-registered room ${room}`);
    } catch (error) {
      await setSession({ role: "host", status: "error", room, tabId, registered: false, lastWatchdogRestartAt: Date.now(), error: `Room ${room} is not registered: ${error.message ? error.message : error}. ViMirror will keep retrying while sharing stays on.` });
      await logEvent(`Host watchdog restart failed for room ${room}: ${error.message ? error.message : error}`);
    }

    return session;
  })();

  try {
    return await hostRestarting;
  } finally {
    hostRestarting = null;
  }
}

async function verifyHostSession() {
  session = await loadSession();

  if (session.role !== "host") {
    return session;
  }

  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  const action = hostWatchdogAction(session, Date.now(), contexts.length);

  if (action === "restart") {
    const reason = contexts.length === 0 ? "host process was not running" : `no host heartbeat since status ${session.status}`;
    return restartHostSameRoom(reason);
  }

  return session;
}

async function startHost(tabId, room) {
  if (session.role === "host") {
    await stopHost("replaced by a new share");
  }

  const settings = await loadSettings();

  try {
    await launchHost(tabId, room, settings, { lastWatchdogRestartAt: 0 });
  } catch (error) {
    await stopHost("start failed");
    throw error;
  }

  await logEvent(`Sharing started, room ${room}`);

  return session;
}

async function stopHost(reason) {
  const tabId = session.tabId;
  await chrome.alarms.clear(HOST_WATCHDOG_ALARM);

  try {
    await chrome.runtime.sendMessage({ type: "offscreen-stop-host", reason });
  } catch {
    await closeOffscreen();
  }

  await detachDebugger(tabId);

  if (tabId) {
    await hideOverlay(tabId);
  }

  await setSession({ role: "idle", status: "idle", room: "", peerName: "", tabId: null, registered: false, serverInstance: "", error: "", stats: null });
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

const BACKGROUND_MESSAGE_TYPES = new Set(["get-session", "start-host", "open-host-window", "stop-host", "approve-viewer", "reject-viewer", "set-control", "set-quality", "host-event", "host-input", "host-viewport", "open-app"]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!BACKGROUND_MESSAGE_TYPES.has(message.type)) {
    return false;
  }

  const run = async () => {
    await sessionReady;

    if (message.type === "get-session") {
      return { ok: true, session: await verifyHostSession() };
    }

    if (message.type === "start-host") {
      const started = await startHost(message.tabId, message.room);
      let hostWindowOpened = true;

      try {
        await openHostWindow(message.tabId);
      } catch (error) {
        hostWindowOpened = false;
        await logEvent(`Host window could not open after sharing started: ${error.message ? error.message : error}`);
      }

      return { ok: true, session: started, hostWindowOpened };
    }

    if (message.type === "open-host-window") {
      await openHostWindow(message.tabId);
      return { ok: true, session };
    }

    if (message.type === "stop-host") {
      return { ok: true, session: await stopHost(message.reason) };
    }

    if (message.type === "approve-viewer" || message.type === "reject-viewer") {
      return decideViewer(message.type);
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
      if (session.role !== "host" || message.session.room !== session.room) {
        return { ok: true, ignored: true };
      }

      const previous = { status: session.status, peerName: session.peerName };
      await setSession({ ...message.session, error: message.session.status === "error" ? message.log : "" });

      if (message.log) {
        await logEvent(message.log);
      }

      if (approvalTransition(previous, session)) {
        await notifyApprovalNeeded();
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

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== HOST_WATCHDOG_ALARM) {
    return;
  }

  await sessionReady;
  await verifyHostSession();
});

chrome.notifications.onButtonClicked.addListener(async (notificationId, buttonIndex) => {
  if (notificationId !== APPROVAL_NOTIFICATION_ID) {
    return;
  }

  const decision = notificationButtonDecision(buttonIndex);

  if (!decision) {
    return;
  }

  try {
    const result = await decideViewer(decision);

    if (!result.ok) {
      await chrome.notifications.clear(APPROVAL_NOTIFICATION_ID);
      await logEvent(`Approval notification ignored: ${result.error}`);
    }
  } catch (error) {
    await logEvent(`Approval from notification failed: ${error.message ? error.message : error}`);
    await openHostWindow(session.tabId).catch(() => {});
  }
});

chrome.notifications.onClicked.addListener(async notificationId => {
  if (notificationId !== APPROVAL_NOTIFICATION_ID) {
    return;
  }

  await sessionReady;
  await openHostWindow(session.tabId).catch(error => logEvent(`Host window could not open from notification: ${error.message ? error.message : error}`));
});

chrome.windows.onRemoved.addListener(async windowId => {
  const stored = await chrome.storage.session.get("hostWindowId");

  if (stored.hostWindowId === windowId) {
    await chrome.storage.session.remove("hostWindowId");
  }
});

chrome.tabs.onRemoved.addListener(async tabId => {
  await sessionReady;

  if (session.role === "host" && session.tabId === tabId) {
    await stopHost("shared tab closed");
  }
});

chrome.debugger.onDetach.addListener(source => {
  if (session.tabId === source.tabId) {
    debuggerAttached = false;
  }
});
