import assert from "node:assert/strict";
import test from "node:test";

import { MAX_CLIPBOARD_CHARS, clipboardText, generateRoomCode, mapPoint, normalizeRoomCode, qualityPreset, reconnectDelayMs, sanitizeDisplayName, validateRoomCode, validateServerUrl, wheelDelta } from "../extension/scripts/core.js";

test("generateRoomCode maps entropy to an unambiguous code", () => {
  assert.equal(generateRoomCode([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]), "ABCD-EFGH");
  assert.equal(generateRoomCode(new Array(16).fill(255)), "9999-9999");
  assert.equal(generateRoomCode([]), "AAAA-AAAA");
  assert.ok(validateRoomCode(generateRoomCode(new Array(16).fill(42))));
});

test("generateRoomCode is deterministic and entropy sensitive", () => {
  assert.equal(generateRoomCode(new Array(16).fill(7)), generateRoomCode(new Array(16).fill(7)));
  assert.notEqual(generateRoomCode(new Array(16).fill(7)), generateRoomCode(new Array(16).fill(8)));

  for (let byte = 0; byte <= 255; byte += 1) {
    const code = generateRoomCode(new Array(8).fill(byte));
    assert.ok(validateRoomCode(code), code);
    assert.ok(!/[01IO]/.test(code), code);
  }
});

test("normalizeRoomCode canonicalizes user input", () => {
  assert.equal(normalizeRoomCode("abcd-efgh"), "ABCD-EFGH");
  assert.equal(normalizeRoomCode("abcdefgh"), "ABCD-EFGH");
  assert.equal(normalizeRoomCode(" abcd efgh "), "ABCD-EFGH");
  assert.equal(normalizeRoomCode("ABCD_EFGH"), "ABCD-EFGH");
  assert.equal(normalizeRoomCode("abc"), "ABC");
  assert.equal(normalizeRoomCode(""), "");
});

test("validateRoomCode accepts only canonical unambiguous codes", () => {
  assert.ok(validateRoomCode("ABCD-EFGH"));
  assert.ok(validateRoomCode("2345-6789"));

  for (const code of ["ABCDEFGH", "abcd-efgh", "ABC-EFGH", "ABCD-EFG", "ABCD-EFGHI", "ABCI-EFGH", "ABCO-EFGH", "ABC0-EFGH", "ABC1-EFGH", ""]) {
    assert.ok(!validateRoomCode(code), code);
  }
});

test("qualityPreset returns known presets", () => {
  assert.deepEqual(qualityPreset("saver"), { maxBitrate: 600000, maxFps: 15, scale: 2 });
  assert.deepEqual(qualityPreset("balanced"), { maxBitrate: 2500000, maxFps: 30, scale: 1 });
  assert.deepEqual(qualityPreset("sharp"), { maxBitrate: 6000000, maxFps: 60, scale: 1 });
  assert.deepEqual(qualityPreset(" Balanced "), qualityPreset("balanced"));
  assert.equal(qualityPreset("ultra"), null);
  assert.equal(qualityPreset(""), null);
});

test("mapPoint maps normalized coordinates to tab pixels", () => {
  assert.deepEqual(mapPoint(0, 0, 1920, 1080, 1280, 720), [0, 0]);
  assert.deepEqual(mapPoint(0.5, 0.5, 1920, 1080, 1280, 720), [640, 360]);
  assert.deepEqual(mapPoint(1, 1, 960, 540, 1280, 720), [1280, 720]);
});

test("mapPoint clamps out of range and invalid input", () => {
  assert.deepEqual(mapPoint(-0.5, 1.5, 1920, 1080, 1280, 720), [0, 720]);
  assert.deepEqual(mapPoint(Number.NaN, Number.POSITIVE_INFINITY, 1920, 1080, 1280, 720), [0, 720]);
  assert.deepEqual(mapPoint(0.5, 0.5, 0, 1080, 1280, 720), [0, 0]);
  assert.deepEqual(mapPoint(0.5, 0.5, 1920, 1080, -1, 720), [0, 0]);
  assert.deepEqual(mapPoint(0.5, 0.5, Number.NaN, 1080, 1280, 720), [0, 0]);
});

test("reconnectDelayMs grows exponentially with deterministic jitter", () => {
  assert.equal(reconnectDelayMs(1), reconnectDelayMs(1));
  assert.ok(reconnectDelayMs(0) >= 1000 && reconnectDelayMs(0) <= 1250);
  assert.ok(reconnectDelayMs(1) >= 1000 && reconnectDelayMs(1) <= 1250);
  assert.ok(reconnectDelayMs(2) >= 2000 && reconnectDelayMs(2) <= 2250);
  assert.ok(reconnectDelayMs(3) >= 4000 && reconnectDelayMs(3) <= 4250);
  assert.ok(reconnectDelayMs(2) > reconnectDelayMs(1));
  assert.ok(reconnectDelayMs(3) > reconnectDelayMs(2));
});

test("reconnectDelayMs is capped", () => {
  assert.equal(reconnectDelayMs(6), 30000);
  assert.equal(reconnectDelayMs(100), 30000);
});

test("validateServerUrl accepts ws and wss base URLs", () => {
  for (const url of ["ws://127.0.0.1:8788", "ws://localhost:8788", "wss://example.com", "wss://example.com/vimirror", "wss://example.com/vimirror/", "ws://[::1]:8788", "WSS://mirror.example.com:443/base-path_1"]) {
    assert.ok(validateServerUrl(url), url);
  }
});

test("validateServerUrl rejects bad schemes hosts and ports", () => {
  for (const url of ["http://127.0.0.1:8788", "127.0.0.1:8788", "ws://", "ws:///path", "ws://exa mple.com", "ws://example.com:0", "ws://example.com:65536", "ws://example.com:abc", "ws://-example.com", "ws://example..com", "ws://user:pass@example.com", ""]) {
    assert.ok(!validateServerUrl(url), url);
  }
});

test("validateServerUrl rejects query fragment and bad paths", () => {
  assert.ok(!validateServerUrl("ws://example.com?room=ABCD-EFGH"));
  assert.ok(!validateServerUrl("ws://example.com#fragment"));
  assert.ok(!validateServerUrl("ws://example.com\\path"));
  assert.ok(!validateServerUrl("ws://example.com/%zz"));
  assert.ok(validateServerUrl("ws://example.com/base%20path"));
});

test("sanitizeDisplayName trims and collapses whitespace", () => {
  assert.equal(sanitizeDisplayName("  My   profile  "), "My profile");
  assert.equal(sanitizeDisplayName("\tLaptop\nPC\r\n"), "Laptop PC");
  assert.equal(sanitizeDisplayName("Farhan"), "Farhan");
});

test("sanitizeDisplayName strips hidden characters and caps length", () => {
  assert.equal(sanitizeDisplayName("La\u200bp\u0007top\u202e"), "Laptop");
  assert.equal([...sanitizeDisplayName("a".repeat(50))].length, 40);
  assert.equal(sanitizeDisplayName("   "), "");
  assert.equal(sanitizeDisplayName(""), "");
});

test("clipboardText caps shared clipboard payloads", () => {
  assert.equal(clipboardText("meow"), "meow");
  assert.equal([...clipboardText("a".repeat(MAX_CLIPBOARD_CHARS + 10))].length, MAX_CLIPBOARD_CHARS);
});

test("wheelDelta normalizes line and page scrolling", () => {
  assert.equal(wheelDelta(120, 0, 800), 120);
  assert.equal(wheelDelta(3, 1, 800), 48);
  assert.equal(wheelDelta(1, 2, 800), 800);
  assert.equal(wheelDelta(Number.NaN, 0, 800), 0);
});
