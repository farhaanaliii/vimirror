const ROOM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_DISPLAY_NAME_CHARS = 40;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_CAP_MS = 30000;
export const MAX_CLIPBOARD_CHARS = 32768;

export function generateRoomCode(entropy) {
  let code = "";

  for (let index = 0; index < 8; index += 1) {
    if (index === 4) {
      code += "-";
    }

    const byte = entropy.length === 0 ? 0 : entropy[index % entropy.length];
    code += ROOM_ALPHABET[byte % 32];
  }

  return code;
}

export function normalizeRoomCode(input) {
  const cleaned = [...input].filter(character => !/\s/.test(character) && character !== "-" && character !== "_").join("").toUpperCase();
  const characters = [...cleaned];

  if (characters.length !== 8) {
    return cleaned;
  }

  return `${characters.slice(0, 4).join("")}-${characters.slice(4).join("")}`;
}

export function validateRoomCode(input) {
  if (input.length !== 9 || input[4] !== "-") {
    return false;
  }

  return [...input].every((character, index) => index === 4 || ROOM_ALPHABET.includes(character));
}

export function qualityPreset(name) {
  switch (name.trim().toLowerCase()) {
    case "saver":
      return { maxBitrate: 600000, maxFps: 15, scale: 2 };
    case "balanced":
      return { maxBitrate: 2500000, maxFps: 30, scale: 1 };
    case "sharp":
      return { maxBitrate: 6000000, maxFps: 60, scale: 1 };
    default:
      return null;
  }
}

export function mapPoint(x, y, videoW, videoH, tabW, tabH) {
  if (![videoW, videoH, tabW, tabH].every(value => Number.isFinite(value) && value > 0)) {
    return [0, 0];
  }

  return [clampNormalized(x) * tabW, clampNormalized(y) * tabH];
}

function clampNormalized(value) {
  if (Number.isNaN(value)) {
    return 0;
  }

  return Math.min(1, Math.max(0, value));
}

export function reconnectDelayMs(attempt) {
  const exponent = Math.min(Math.max(attempt - 1, 0), 5);
  const base = RECONNECT_BASE_MS << exponent;
  const jitter = ((Math.imul(attempt, 2654435761) >>> 24) % 251);

  return Math.min(base + jitter, RECONNECT_CAP_MS);
}

export function validateServerUrl(url) {
  if (url.length === 0 || /[\s\u0000-\u001f\u007f]/.test(url)) {
    return false;
  }

  const match = /^(ws|wss):\/\/(.+)$/i.exec(url);

  if (!match) {
    return false;
  }

  const rest = match[2];

  if (rest.includes("?") || rest.includes("#") || rest.includes("\\")) {
    return false;
  }

  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const path = slash === -1 ? "" : rest.slice(slash);

  return validAuthority(authority) && validPath(path);
}

function validAuthority(authority) {
  if (authority.length === 0 || authority.includes("@")) {
    return false;
  }

  if (authority.startsWith("[")) {
    return validBracketedAuthority(authority.slice(1));
  }

  const colon = authority.lastIndexOf(":");
  const host = colon === -1 ? authority : authority.slice(0, colon);
  const port = colon === -1 ? null : authority.slice(colon + 1);

  return validHost(host) && (port === null || validPort(port));
}

function validBracketedAuthority(bracketed) {
  const close = bracketed.indexOf("]");

  if (close === -1) {
    return false;
  }

  const host = bracketed.slice(0, close);
  const tail = bracketed.slice(close + 1);

  if (host.length === 0 || !host.includes(":") || !/^[0-9a-fA-F:.]+$/.test(host)) {
    return false;
  }

  return tail === "" || (tail.startsWith(":") && validPort(tail.slice(1)));
}

function validHost(host) {
  if (host.length === 0 || host.length > 253 || host.startsWith(".") || host.endsWith(".")) {
    return false;
  }

  return host.split(".").every(label => label.length > 0 && label.length <= 63 && !label.startsWith("-") && !label.endsWith("-") && /^[A-Za-z0-9-]+$/.test(label));
}

function validPort(port) {
  return /^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

function validPath(path) {
  for (let index = 0; index < path.length; index += 1) {
    const character = path[index];

    if (character === "%") {
      if (!/^[0-9a-fA-F]{2}$/.test(path.slice(index + 1, index + 3))) {
        return false;
      }

      index += 2;
    } else if (!/^[A-Za-z0-9\-._~!$&'()*+,;=:@/]$/.test(character)) {
      return false;
    }
  }

  return true;
}

export function sanitizeDisplayName(name) {
  let sanitized = "";
  let pendingSpace = false;

  for (const character of name) {
    if (/\s/.test(character)) {
      pendingSpace = sanitized.length > 0;
      continue;
    }

    if (isHiddenCharacter(character)) {
      continue;
    }

    if (pendingSpace) {
      sanitized += " ";
      pendingSpace = false;
    }

    sanitized += character;
  }

  return [...sanitized].slice(0, MAX_DISPLAY_NAME_CHARS).join("").trimEnd();
}

function isHiddenCharacter(character) {
  const code = character.codePointAt(0);
  return code <= 0x1f || code === 0x7f || (code >= 0x200b && code <= 0x200f) || (code >= 0x202a && code <= 0x202e) || code === 0x2060 || code === 0xfeff;
}

export function clipboardText(text) {
  return [...text].slice(0, MAX_CLIPBOARD_CHARS).join("");
}

export const APPROVAL_NOTIFICATION_ID = "vimirror-approval";
export const WAITING_APPROVAL_TEXT = "Waiting for the host to approve. On the host computer, the host clicks Approve in the ViMirror side panel, in the ViMirror notification, or at the top of the ViMirror extension app page. The ViMirror toolbar badge shows when a viewer is waiting. Video starts only after approval.";

export function approvalRequestText(peerName, controlEnabled) {
  const name = typeof peerName === "string" ? sanitizeDisplayName(peerName) : "";
  const who = name ? name : "A viewer";
  const control = controlEnabled ? "Remote control is on, so the viewer can click and type in the tab after approval." : "Remote control is off, so the viewer can only watch after approval.";
  return `${who} wants to watch your shared tab. Nothing is streaming yet. ${control}`;
}

export function approvalNotification(peerName, controlEnabled) {
  return {
    type: "basic",
    title: "ViMirror: approval needed",
    message: `${approvalRequestText(peerName, controlEnabled)} Click Approve or Reject here, or click the ViMirror toolbar icon to open the side panel.`,
    buttons: [{ title: "Approve" }, { title: "Reject" }],
    priority: 2,
    requireInteraction: true
  };
}

export function notificationButtonDecision(buttonIndex) {
  if (buttonIndex === 0) {
    return "approve-viewer";
  }

  if (buttonIndex === 1) {
    return "reject-viewer";
  }

  return null;
}

export function badgeForStatus(status) {
  switch (status) {
    case "awaiting-approval":
      return { text: "1", color: "#dc3545", title: "ViMirror: viewer waiting - click to approve or reject" };
    case "waiting":
      return { text: "WAIT", color: "#0d6efd", title: "ViMirror: sharing, waiting for a viewer - click for the room code" };
    case "connecting":
      return { text: "WAIT", color: "#0d6efd", title: "ViMirror: viewer approved, connecting - click for details" };
    case "reconnecting":
      return { text: "WAIT", color: "#fd7e14", title: "ViMirror: reconnecting - click for details" };
    case "live":
      return { text: "LIVE", color: "#198754", title: "ViMirror: sharing live - click to stop or change control" };
    case "error":
      return { text: "!", color: "#dc3545", title: "ViMirror: sharing error - click for details" };
    default:
      return { text: "", color: "#6c757d", title: "ViMirror" };
  }
}

export function hostSessionStatus({ registered, approved, live, viewerName }) {
  if (!registered) {
    return "reconnecting";
  }

  if (approved) {
    return live ? "live" : "connecting";
  }

  return viewerName ? "awaiting-approval" : "waiting";
}

export function approvalKey(session) {
  return session.status === "awaiting-approval" ? `${session.room}:${session.peerName}` : "";
}

export function approvalTransition(previous, next) {
  if (next.status !== "awaiting-approval") {
    return false;
  }

  return previous.status !== "awaiting-approval" || previous.peerName !== next.peerName;
}

export const HOST_WATCHDOG_STALE_MS = 20000;
export const HOST_WATCHDOG_COOLDOWN_MS = 15000;

export function hostWatchdogAction(session, now, offscreenCount) {
  if (session.role !== "host" || !session.room || !session.tabId) {
    return "none";
  }

  if (session.lastWatchdogRestartAt && now - session.lastWatchdogRestartAt < HOST_WATCHDOG_COOLDOWN_MS) {
    return "none";
  }

  if (offscreenCount === 0) {
    return "restart";
  }

  const updatedAt = typeof session.updatedAt === "number" ? session.updatedAt : session.startedAt;

  if (typeof updatedAt !== "number" || now - updatedAt <= HOST_WATCHDOG_STALE_MS) {
    return "none";
  }

  return "restart";
}

export function wheelDelta(delta, mode, pageSize) {
  if (!Number.isFinite(delta)) {
    return 0;
  }

  if (mode === 1) {
    return delta * 16;
  }

  if (mode === 2) {
    return delta * (Number.isFinite(pageSize) && pageSize > 0 ? pageSize : 800);
  }

  return delta;
}

export const ROOM_CODE_FORMAT_ERROR = "Room code format is invalid. Enter 8 letters or numbers like ABCD-EFGH, without 0, 1, I, or O.";
export const ROOM_NOT_FOUND_ERROR = "Room not found on this ViMirror server. The code format is valid, but no host is registered with that code here. The host may have stopped, the ViMirror app may have restarted, or the host and viewer may be using different server URLs. Ask the host to check the ViMirror side panel to check the room code, or share again.";

export function joinErrorCode(message) {
  if (message.code) {
    return message.code;
  }

  if (message.message === "room not found") {
    return "room_not_found";
  }

  if (message.message === "room is full") {
    return "room_full";
  }

  return "server_error";
}

export function isTerminalJoinError(message) {
  const code = joinErrorCode(message);
  return code === "room_not_found" || code === "room_full" || code === "too_many_rooms";
}

export function joinErrorText(message) {
  const code = joinErrorCode(message);

  if (code === "room_not_found") {
    return ROOM_NOT_FOUND_ERROR;
  }

  if (code === "room_full") {
    return "That room already has a viewer. Ask the host to stop sharing and share again for a new room code.";
  }

  return message.message;
}
