import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { APPROVAL_NOTIFICATION_ID, ROOM_CODE_FORMAT_ERROR, ROOM_NOT_FOUND_ERROR, WAITING_APPROVAL_TEXT, approvalNotification, approvalRequestText, approvalTransition, badgeForStatus, hostWatchdogAction, hostWindowPath, isHostWindowMode, isTerminalJoinError, joinErrorText, notificationButtonDecision } from "../extension/scripts/core.js";

function read(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

test("approvalRequestText names the viewer and the control state", () => {
  assert.match(approvalRequestText("Laptop", true), /^Laptop wants to watch your shared tab\./);
  assert.match(approvalRequestText("Laptop", true), /Remote control is on/);
  assert.match(approvalRequestText("Laptop", false), /Remote control is off/);
  assert.match(approvalRequestText("", true), /^A viewer wants/);
  assert.match(approvalRequestText(undefined, true), /^A viewer wants/);
  assert.match(approvalRequestText("  Bad\u200b  Name  ", true), /^Bad Name wants/);
});

test("approvalNotification carries Approve and Reject buttons and stays until decided", () => {
  const notification = approvalNotification("Laptop", true);
  assert.equal(notification.type, "basic");
  assert.deepEqual(notification.buttons, [{ title: "Approve" }, { title: "Reject" }]);
  assert.equal(notification.requireInteraction, true);
  assert.match(notification.message, /Laptop wants to watch/);
  assert.match(notification.message, /ViMirror host window/);
  assert.equal(APPROVAL_NOTIFICATION_ID, "vimirror-approval");
});

test("notificationButtonDecision maps buttons in order and ignores others", () => {
  assert.equal(notificationButtonDecision(0), "approve-viewer");
  assert.equal(notificationButtonDecision(1), "reject-viewer");
  assert.equal(notificationButtonDecision(2), null);
  assert.equal(notificationButtonDecision(-1), null);
});

test("badgeForStatus makes approval distinct from waiting and live", () => {
  assert.deepEqual(badgeForStatus("awaiting-approval"), { text: "1", color: "#dc3545", title: "ViMirror: viewer waiting - click to approve or reject" });
  assert.equal(badgeForStatus("waiting").text, "WAIT");
  assert.equal(badgeForStatus("live").text, "LIVE");
  assert.equal(badgeForStatus("idle").text, "");
  assert.notEqual(badgeForStatus("awaiting-approval").text, badgeForStatus("waiting").text);
});

test("approvalTransition fires once per waiting viewer, not on duplicate reports", () => {
  assert.ok(approvalTransition({ status: "waiting", peerName: "" }, { status: "awaiting-approval", peerName: "Laptop" }));
  assert.ok(!approvalTransition({ status: "awaiting-approval", peerName: "Laptop" }, { status: "awaiting-approval", peerName: "Laptop" }));
  assert.ok(approvalTransition({ status: "awaiting-approval", peerName: "Laptop" }, { status: "awaiting-approval", peerName: "Phone" }));
  assert.ok(!approvalTransition({ status: "awaiting-approval", peerName: "Laptop" }, { status: "connecting", peerName: "Laptop" }));
  assert.ok(!approvalTransition({ status: "idle" }, { status: "waiting", peerName: "" }));
});

test("hostWindowPath reuses the popup page in host mode with the shared tab", () => {
  assert.equal(hostWindowPath(42), "pages/popup.html?mode=host&tabId=42");
  assert.equal(hostWindowPath(null), "pages/popup.html?mode=host");
  assert.equal(hostWindowPath(0), "pages/popup.html?mode=host");
  assert.equal(hostWindowPath("42"), "pages/popup.html?mode=host");
  assert.ok(isHostWindowMode("?mode=host&tabId=42"));
  assert.ok(!isHostWindowMode("?tabId=42"));
  assert.ok(!isHostWindowMode(""));
});

test("waiting text tells the viewer exactly where the host approves", () => {
  assert.match(WAITING_APPROVAL_TEXT, /host window that opened when sharing started/);
  assert.match(WAITING_APPROVAL_TEXT, /ViMirror notification/);
  assert.match(WAITING_APPROVAL_TEXT, /extension app page/);
  assert.match(WAITING_APPROVAL_TEXT, /Video starts only after approval/);
});

test("background opens the host window on share and wires notification buttons", () => {
  const background = read("extension/scripts/background.js");
  assert.match(background, /chrome\.windows\.create/);
  assert.match(background, /hostWindowPath\(/);
  assert.match(background, /chrome\.notifications\.onButtonClicked\.addListener/);
  assert.match(background, /chrome\.notifications\.onClicked\.addListener/);
  assert.match(background, /approvalTransition\(previous, session\)/);
  assert.match(background, /badgeForStatus\(session\.status\)/);
});

test("offscreen does not re-report approval for an already approved viewer", () => {
  const offscreen = read("extension/scripts/offscreen.js");
  assert.match(offscreen, /async function approveViewer\(\) \{[\s\S]*?if \(approved\) \{/);
  assert.match(offscreen, /if \(!approved\) \{\n        report\("awaiting-approval"/);
  assert.match(offscreen, /report\(hostStatus\(\), previousInstance/);
});

test("popup and app page expose actionable approval and host window controls", () => {
  const popup = read("extension/pages/popup.html");
  const app = read("extension/pages/app.html");
  for (const page of [popup, app]) {
    assert.match(page, /id="approval-box" class="alert alert-warning/);
    assert.match(page, /id="approve" class="btn btn-success/);
    assert.match(page, /id="reject" class="btn btn-outline-danger/);
    assert.match(page, /id="open-host"/);
    assert.match(page, /Approval needed/);
  }

  assert.ok(app.indexOf('id="approval-box"') < app.indexOf('class="nav nav-tabs"'), "app approval sits above the tabs so no tab can hide it");
});

test("web viewer waiting state uses the shared exact approval guidance", () => {
  const viewer = read("web/scripts/viewer.js");
  assert.match(viewer, /WAITING_APPROVAL_TEXT/);
  assert.match(viewer, /setStatus\("waiting-approval", WAITING_APPROVAL_TEXT\)/);
  assert.match(read("web/index.html"), /host window that opened when sharing started/);
});

test("extension contexts only answer their own runtime messages", () => {
  const background = read("extension/scripts/background.js");
  const offscreen = read("extension/scripts/offscreen.js");
  assert.match(offscreen, /if \(!message\.type\.startsWith\("offscreen-"\)\) \{\n    return false;/);
  assert.match(background, /BACKGROUND_MESSAGE_TYPES\.has\(message\.type\)/);
  assert.match(background, /message\.session\.room !== session\.room/);
  assert.match(offscreen, /isCurrentHost\(generation, currentSocket\)/);
});

test("popup never renders an undefined session role", () => {
  const popup = read("extension/scripts/popup.js");
  assert.match(popup, /requireSession\(response\)/);
  assert.match(popup, /typeof response\.session\.role !== "string"/);
  assert.match(popup, /changes\.session\.newValue\) \{/);
});

test("viewers treat a closed room as terminal, never waiting or reconnecting", () => {
  for (const path of ["web/scripts/viewer.js", "extension/scripts/app.js"]) {
    const viewer = read(path);
    assert.match(viewer, /message\.type === "room-closed"/, path);
    assert.match(viewer, /closeRoom\(\) \{/, path);
    assert.match(viewer, /room was closed\. Ask the host to share again, then enter the new room code/, path);
    assert.doesNotMatch(viewer, /Host left\. Waiting for the host to share again/, path);
  }
});

test("GUI shell is square and fills the window frame", () => {
  const main = read("crates/vimirror/src/main.rs");
  const ui = read("crates/vimirror/src/ui.rs");
  assert.match(main, /WindowBackgroundAppearance::Opaque/);
  assert.doesNotMatch(ui, /SHELL_INSET|shell_shadow/);
});

test("approval surfaces contain no em dash", () => {
  for (const path of ["extension/scripts/core.js", "extension/scripts/background.js", "extension/scripts/popup.js", "extension/scripts/app.js", "extension/scripts/offscreen.js", "extension/pages/popup.html", "extension/pages/app.html", "web/scripts/viewer.js", "web/index.html"]) {
    assert.ok(!read(path).includes("\u2014"), path);
  }
});

test("invalid room format is distinct from a valid code with no registered host", () => {
  assert.match(ROOM_CODE_FORMAT_ERROR, /format is invalid/);
  assert.match(ROOM_NOT_FOUND_ERROR, /code format is valid, but no host is registered/);
  assert.match(ROOM_NOT_FOUND_ERROR, /different server URLs/);
  assert.equal(joinErrorText({ code: "room_not_found", message: "room not found" }), ROOM_NOT_FOUND_ERROR);
  assert.equal(joinErrorText({ message: "room not found" }), ROOM_NOT_FOUND_ERROR);
  assert.ok(isTerminalJoinError({ code: "room_not_found", message: "room not found" }));
  assert.ok(isTerminalJoinError({ message: "room is full" }));
  assert.ok(!isTerminalJoinError({ code: "peer_not_connected", message: "peer is not connected" }));
});

test("host only waits after joined registration and heartbeats the same room", () => {
  const offscreen = read("extension/scripts/offscreen.js");
  const background = read("extension/scripts/background.js");
  assert.match(background, /status: "connecting", room, tabId, peerName: "", registered: false/);
  assert.doesNotMatch(offscreen, /addEventListener\("open"[\s\S]*?report\("waiting"/);
  assert.match(offscreen, /message\.type === "joined"/);
  assert.match(offscreen, /registered = true/);
  assert.match(offscreen, /startHeartbeat\(generation, currentSocket\)/);
  assert.match(offscreen, /JSON\.stringify\(\{ type: "ping" \}\)/);
  assert.match(offscreen, /registration check timed out, reconnecting to re-register the same room/);
  assert.match(offscreen, /server restarted, re-registered the same room/);
  assert.match(offscreen, /Room \$\{config\.room\} is no longer registered/);
  assert.match(background, /verifyHostSession/);
  assert.match(background, /host process was not running/);
});

test("viewers wait for approval only after joined and never auto-retry unknown rooms", () => {
  for (const path of ["web/scripts/viewer.js", "extension/scripts/app.js"]) {
    const viewer = read(path);
    assert.match(viewer, /checking room registration/, path);
    assert.match(viewer, /this\.joinedRoom = true;[\s\S]*?setStatus\("waiting-approval", WAITING_APPROVAL_TEXT\)/, path);
    assert.match(viewer, /isTerminalJoinError\(message\)/, path);
    assert.match(viewer, /failJoin\(joinErrorText\(message\),/, path);
    assert.doesNotMatch(viewer, /Waiting for the host room to open/, path);
    assert.doesNotMatch(viewer, /reconnectAttempt < 4/, path);
    assert.doesNotMatch(viewer, /room code is not valid/, path);
  }
});

test("host watchdog restarts a dead or silent host in the same room", () => {
  const now = 1000000;
  const base = { role: "host", room: "ABCD-EFGH", tabId: 7, status: "waiting", registered: true, updatedAt: now, startedAt: now, lastWatchdogRestartAt: 0 };
  assert.equal(hostWatchdogAction(base, now, 1), "none");
  assert.equal(hostWatchdogAction(base, now, 0), "restart");
  assert.equal(hostWatchdogAction({ ...base, status: "reconnecting", registered: false, updatedAt: now - 21000 }, now, 1), "restart");
  assert.equal(hostWatchdogAction({ ...base, updatedAt: now - 21000 }, now, 1), "restart");
  assert.equal(hostWatchdogAction({ ...base, updatedAt: now - 19000 }, now, 1), "none");
  assert.equal(hostWatchdogAction({ ...base, lastWatchdogRestartAt: now - 5000 }, now, 0), "none");
  assert.equal(hostWatchdogAction({ ...base, role: "idle" }, now, 0), "none");
  assert.equal(hostWatchdogAction({ role: "idle", status: "idle" }, now, 0), "none");
});

test("background watchdog alarm and host window poll recover the host", () => {
  const background = read("extension/scripts/background.js");
  const popup = read("extension/scripts/popup.js");
  const manifest = read("extension/manifest.json");
  assert.match(background, /chrome\.alarms\.create\(HOST_WATCHDOG_ALARM, \{ periodInMinutes: 0\.5 \}\)/);
  assert.match(background, /chrome\.alarms\.onAlarm\.addListener/);
  assert.match(background, /hostWatchdogAction\(session, Date\.now\(\), contexts\.length\)/);
  assert.match(background, /restartHostSameRoom/);
  assert.match(background, /"DISPLAY_MEDIA"/);
  assert.match(popup, /setInterval\(async \(\) => \{[\s\S]*?get-session/);
  assert.match(manifest, /"alarms"/);
});
