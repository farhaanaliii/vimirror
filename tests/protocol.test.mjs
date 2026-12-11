import assert from "node:assert/strict";
import test from "node:test";
import { checkViMirrorServer, contentRect, formatBitrate, mouseButtonName, mouseButtonsMask, normalizedPoint, serverHealthUrl, signalingUrl, virtualKeyCode } from "../extension/scripts/protocol.js";

test("contentRect letterboxes wide video", () => {
  const rect = contentRect(1000, 1000, 1920, 1080);
  assert.equal(Math.round(rect.width), 1000);
  assert.equal(Math.round(rect.height), 563);
  assert.equal(Math.round(rect.top), 219);
});

test("normalizedPoint rejects clicks in letterbox bars", () => {
  const rect = contentRect(1000, 1000, 1920, 1080);
  assert.equal(normalizedPoint(500, 100, rect), null);
  assert.deepEqual(normalizedPoint(500, 500, rect), { x: 0.5, y: 0.5 });
});

test("signalingUrl builds room URL", () => {
  assert.equal(signalingUrl("ws://127.0.0.1:8788", "ABCD-EFGH", "viewer", "Laptop"), "ws://127.0.0.1:8788/ws?room=ABCD-EFGH&role=viewer&name=Laptop");
  assert.equal(signalingUrl("wss://example.com/vimirror/", "ABCD-EFGH", "host", "PC"), "wss://example.com/vimirror/ws?room=ABCD-EFGH&role=host&name=PC");
});

test("serverHealthUrl maps websocket schemes", () => {
  assert.equal(serverHealthUrl("ws://127.0.0.1:8788"), "http://127.0.0.1:8788/health");
  assert.equal(serverHealthUrl("wss://example.com/vimirror"), "https://example.com/vimirror/health");
});

test("virtualKeyCode maps common keys", () => {
  assert.equal(virtualKeyCode("Enter", "Enter"), 13);
  assert.equal(virtualKeyCode("KeyA", "a"), 65);
  assert.equal(virtualKeyCode("Digit7", "7"), 55);
  assert.equal(virtualKeyCode("F5", "F5"), 116);
});

test("formatBitrate uses readable units", () => {
  assert.equal(formatBitrate(500), "500 bps");
  assert.equal(formatBitrate(250000), "250 kbps");
  assert.equal(formatBitrate(2500000), "2.50 Mbps");
});

test("mouseButtonName maps right and middle buttons", () => {
  assert.equal(mouseButtonName(0), "left");
  assert.equal(mouseButtonName(1), "middle");
  assert.equal(mouseButtonName(2), "right");
});

test("mouseButtonsMask keeps only left right middle bits", () => {
  assert.equal(mouseButtonsMask(3), 3);
  assert.equal(mouseButtonsMask(31), 7);
  assert.equal(mouseButtonsMask(Number.NaN), 0);
});

test("checkViMirrorServer accepts only ViMirror health identity", async () => {
  const ok = async () => ({ ok: true, status: 200, json: async () => ({ status: "ok", service: "vimirror", instance: "instance-1", rooms: 0, connections: 1 }) });
  assert.equal((await checkViMirrorServer("ws://127.0.0.1:9001", ok)).service, "vimirror");

  const wrong = async () => ({ ok: true, status: 200, json: async () => ({ status: "ok", service: "other" }) });
  await assert.rejects(() => checkViMirrorServer("ws://127.0.0.1:9001", wrong), /not ViMirror/);

  const oldBuild = async () => ({ ok: true, status: 200, json: async () => ({ status: "ok", service: "vimirror" }) });
  await assert.rejects(() => checkViMirrorServer("ws://127.0.0.1:9001", oldBuild), /older build without room registration checks/);

  const down = async () => { throw new Error("refused"); };
  await assert.rejects(() => checkViMirrorServer("ws://127.0.0.1:9001", down), /Cannot reach ViMirror/);
});
