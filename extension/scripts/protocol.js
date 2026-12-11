export const QUALITY_PRESETS = {
  saver: { label: "Data saver", maxBitrate: 600000, maxFps: 15, scale: 2 },
  balanced: { label: "Balanced", maxBitrate: 2500000, maxFps: 30, scale: 1 },
  sharp: { label: "Sharp", maxBitrate: 6000000, maxFps: 60, scale: 1 }
};

export function contentRect(containerWidth, containerHeight, videoWidth, videoHeight) {
  if (containerWidth <= 0 || containerHeight <= 0 || videoWidth <= 0 || videoHeight <= 0) {
    throw new Error("video is not ready");
  }

  const scale = Math.min(containerWidth / videoWidth, containerHeight / videoHeight);
  const width = videoWidth * scale;
  const height = videoHeight * scale;

  return { left: (containerWidth - width) / 2, top: (containerHeight - height) / 2, width, height };
}

export function normalizedPoint(offsetX, offsetY, rect) {
  const x = (offsetX - rect.left) / rect.width;
  const y = (offsetY - rect.top) / rect.height;

  if (x < 0 || x > 1 || y < 0 || y > 1) {
    return null;
  }

  return { x, y };
}

export function virtualKeyCode(code, key) {
  const named = { Enter: 13, Escape: 27, Backspace: 8, Tab: 9, Space: 32, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34 };

  if (Object.hasOwn(named, code)) {
    return named[code];
  }

  if (/^Key[A-Z]$/.test(code)) {
    return code.charCodeAt(3);
  }

  if (/^Digit[0-9]$/.test(code)) {
    return code.charCodeAt(5);
  }

  if (/^F([1-9]|1[0-2])$/.test(code)) {
    return 111 + Number(code.slice(1));
  }

  return key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0;
}

export function modifierMask(event) {
  let mask = 0;

  if (event.altKey) {
    mask |= 1;
  }

  if (event.ctrlKey) {
    mask |= 2;
  }

  if (event.metaKey) {
    mask |= 4;
  }

  if (event.shiftKey) {
    mask |= 8;
  }

  return mask;
}

export function serverHealthUrl(serverUrl) {
  const url = new URL(serverUrl);

  if (url.protocol === "ws:") {
    url.protocol = "http:";
  } else if (url.protocol === "wss:") {
    url.protocol = "https:";
  } else {
    throw new Error("server URL must start with ws:// or wss://");
  }

  url.pathname = `${url.pathname.replace(/\/$/, "")}/health`;
  url.search = "";
  url.hash = "";

  return url.toString();
}

export function signalingUrl(serverUrl, room, role, name) {
  const url = new URL(serverUrl);

  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("server URL must start with ws:// or wss://");
  }

  url.pathname = `${url.pathname.replace(/\/$/, "")}/ws`;
  url.searchParams.set("room", room);
  url.searchParams.set("role", role);
  url.searchParams.set("name", name);

  return url.toString();
}

export function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function formatBitrate(bitsPerSecond) {
  if (bitsPerSecond < 1000) {
    return `${Math.round(bitsPerSecond)} bps`;
  }

  if (bitsPerSecond < 1000000) {
    return `${(bitsPerSecond / 1000).toFixed(0)} kbps`;
  }

  return `${(bitsPerSecond / 1000000).toFixed(2)} Mbps`;
}

export function mouseButtonName(button) {
  if (button === 2) {
    return "right";
  }

  if (button === 1) {
    return "middle";
  }

  return "left";
}

export function mouseButtonsMask(buttons) {
  const mask = Number.isFinite(buttons) ? Math.trunc(buttons) : 0;
  return mask & 7;
}

export async function checkViMirrorServer(serverUrl, fetchImpl = fetch) {
  let healthUrl;

  try {
    healthUrl = serverHealthUrl(serverUrl);
  } catch {
    throw new Error(`Server URL is invalid: ${serverUrl}. Copy the exact ws:// address shown in the ViMirror app.`);
  }

  let response;

  try {
    response = await fetchImpl(healthUrl, { cache: "no-store" });
  } catch {
    throw new Error(`Cannot reach ViMirror at ${serverUrl}. Open the ViMirror app, check its bind address and port, then use the exact URL it shows.`);
  }

  if (!response.ok) {
    throw new Error(`Something answered at ${serverUrl} with HTTP ${response.status}, but it is not ViMirror. Check the bind address and port in the ViMirror app.`);
  }

  let body;

  try {
    body = await response.json();
  } catch {
    throw new Error(`Something answered at ${serverUrl}, but it is not ViMirror. Check the bind address and port in the ViMirror app.`);
  }

  if (body.status !== "ok" || body.service !== "vimirror") {
    throw new Error(`Something answered at ${serverUrl}, but it is not ViMirror. Check the bind address and port in the ViMirror app.`);
  }

  if (typeof body.instance !== "string" || !body.instance || !Number.isInteger(body.rooms) || body.rooms < 0) {
    throw new Error(`The ViMirror app at ${serverUrl} is an older build without room registration checks. Update or restart ViMirror, then share again.`);
  }

  return body;
}
