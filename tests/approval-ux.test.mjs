import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { APPROVAL_NOTIFICATION_ID, WAITING_APPROVAL_TEXT, approvalNotification, approvalRequestText, approvalTransition, badgeForStatus, hostWindowPath, isHostWindowMode, notificationButtonDecision } from "../extension/scripts/core.js";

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
  assert.match(offscreen, /async function approveViewer\(\) \{\n  if \(approved\) \{/);
  assert.match(offscreen, /if \(!approved\) \{\n        report\("awaiting-approval"/);
  assert.match(offscreen, /report\(approved \? "connecting" : viewerName \? "awaiting-approval" : "waiting"/);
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

test("approval surfaces contain no em dash", () => {
  for (const path of ["extension/scripts/core.js", "extension/scripts/background.js", "extension/scripts/popup.js", "extension/scripts/app.js", "extension/scripts/offscreen.js", "extension/pages/popup.html", "extension/pages/app.html", "web/scripts/viewer.js", "web/index.html"]) {
    assert.ok(!read(path).includes("\u2014"), path);
  }
});
