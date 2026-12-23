#!/usr/bin/env node
"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// src/state.ts
var import_node_crypto = require("node:crypto");
var import_node_child_process = require("node:child_process");
var import_node_fs = require("node:fs");
var import_node_os = __toESM(require("node:os"), 1);
var import_node_path = __toESM(require("node:path"), 1);
function homeDir() {
  return process.env.HANDOFF_HUB_HOME ?? import_node_path.default.join(import_node_os.default.homedir(), ".handoff-hub");
}
function sessionsDir() {
  return import_node_path.default.join(homeDir(), "sessions");
}
function stateFile(cwd, sessionId) {
  const key = sessionId ? `session\0${sessionId}` : cwd;
  const hash = (0, import_node_crypto.createHash)("sha256").update(key).digest("hex").slice(0, 16);
  return import_node_path.default.join(sessionsDir(), `${hash}.json`);
}
function cwdSessionStateFile(cwd, sessionId) {
  const hash = (0, import_node_crypto.createHash)("sha256").update(`${cwd}\0${sessionId}`).digest("hex").slice(0, 16);
  return import_node_path.default.join(sessionsDir(), `${hash}.json`);
}
function parentPid(pid) {
  try {
    const out = (0, import_node_child_process.execFileSync)("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8", timeout: 2e3 }).trim();
    const n = parseInt(out, 10);
    return Number.isNaN(n) ? null : n;
  } catch {
    return null;
  }
}
var startCache = /* @__PURE__ */ new Map();
function processStart(pid) {
  if (startCache.has(pid)) return startCache.get(pid);
  let start = null;
  try {
    start = (0, import_node_child_process.execFileSync)("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2e3 }).trim() || null;
  } catch {
    start = null;
  }
  startCache.set(pid, start);
  return start;
}
function fallbackPid(sessionId) {
  const m = sessionId ? /^p(\d+)$/.exec(sessionId) : null;
  return m ? Number(m[1]) : null;
}
function resolveHookSessionId(cwd, sessionId) {
  if (sessionId && (0, import_node_fs.existsSync)(stateFile(cwd, sessionId))) {
    return sessionId;
  }
  const first = process.ppid;
  const candidates = [first];
  const second = parentPid(first);
  if (second) candidates.push(second);
  for (const pid of candidates) {
    if ((0, import_node_fs.existsSync)(stateFile(cwd, `p${pid}`))) {
      return `p${pid}`;
    }
  }
  for (const pid of candidates) {
    const pointed = readSessionPointer(pid);
    if (pointed && (0, import_node_fs.existsSync)(stateFile(cwd, pointed))) {
      return pointed;
    }
  }
  return sessionId;
}
function pointerFile(claudePid) {
  return import_node_path.default.join(sessionsDir(), `pid-${claudePid}.session`);
}
function readSessionPointer(claudePid) {
  try {
    process.kill(claudePid, 0);
  } catch {
    return null;
  }
  try {
    return (0, import_node_fs.readFileSync)(pointerFile(claudePid), "utf8").trim() || null;
  } catch {
    return null;
  }
}
function legacyStateFile(cwd) {
  return stateFile(cwd);
}
function normaliseState(parsed) {
  const { partner, ...rest } = parsed;
  const peers = rest.peers ?? {};
  if (partner && !(partner.id in peers)) {
    peers[partner.id] = { name: partner.name, role: partner.role };
  }
  return { ...rest, peers };
}
function readStateFile(file2) {
  if (!(0, import_node_fs.existsSync)(file2)) {
    return null;
  }
  try {
    const raw = (0, import_node_fs.readFileSync)(file2, "utf8");
    return normaliseState(JSON.parse(raw));
  } catch {
    return null;
  }
}
function ownerChanged(state, sessionId) {
  const pid = fallbackPid(sessionId);
  if (pid === null || state.claudePid === void 0) return false;
  if (state.claudePid !== pid) return true;
  if (!state.claudeStart) return false;
  const now = processStart(pid);
  return now !== null && now !== state.claudeStart;
}
function loadState(cwd, sessionId) {
  const direct = readStateFile(stateFile(cwd, sessionId));
  if (direct && ownerChanged(direct, sessionId)) {
    safeUnlink(stateFile(cwd, sessionId));
    return null;
  }
  if (direct || !sessionId) {
    return direct;
  }
  const oldFile = cwdSessionStateFile(cwd, sessionId);
  const old = readStateFile(oldFile);
  if (old && !ownerChanged(old, sessionId)) {
    saveState(cwd, old, sessionId);
    safeUnlink(oldFile);
    return old;
  }
  const legacy = readStateFile(legacyStateFile(cwd));
  if (!legacy) {
    return null;
  }
  saveState(cwd, legacy, sessionId);
  try {
    (0, import_node_fs.unlinkSync)(legacyStateFile(cwd));
  } catch {
  }
  return legacy;
}
function ensureSessionsDir() {
  const dir = sessionsDir();
  (0, import_node_fs.mkdirSync)(dir, { recursive: true, mode: 448 });
  try {
    (0, import_node_fs.chmodSync)(dir, 448);
  } catch {
  }
}
function saveState(cwd, state, sessionId) {
  const file2 = stateFile(cwd, sessionId);
  ensureSessionsDir();
  const fbPid = fallbackPid(sessionId);
  if (fbPid !== null && state.claudePid === void 0) {
    const start = processStart(fbPid);
    state = { ...state, claudePid: fbPid, ...start ? { claudeStart: start } : {} };
  }
  const tmp = `${file2}.${process.pid}.${Date.now()}.tmp`;
  (0, import_node_fs.writeFileSync)(tmp, JSON.stringify(state, null, 2), { mode: 384 });
  (0, import_node_fs.renameSync)(tmp, file2);
}
function safeUnlink(file2) {
  try {
    (0, import_node_fs.unlinkSync)(file2);
  } catch {
  }
}
var HOUR_MS = 60 * 60 * 1e3;
var DAY_MS = 24 * HOUR_MS;

// src/format.ts
function sanitizeName(name) {
  const cleaned = String(name ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/[\[\]<>{}]/g, "").replace(/\s+/g, " ").trim().slice(0, 40).trim();
  return cleaned || "a room member";
}

// src/update-notice.ts
var import_node_fs2 = require("node:fs");
var import_node_path2 = __toESM(require("node:path"), 1);
var PLUGIN_VERSION = true ? "0.3.20" : "dev";
var UPDATE_COMMAND = "claude plugin marketplace update handoff-hub && claude plugin uninstall handoff-hub@handoff-hub && claude plugin install handoff-hub@handoff-hub";
var parse = (v) => {
  const m = typeof v === "string" ? /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})/.exec(v.trim()) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
function isOlder(a, b) {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}
var file = () => import_node_path2.default.join(homeDir(), "update-available.json");
function updateNotice(current = PLUGIN_VERSION) {
  try {
    if (!(0, import_node_fs2.existsSync)(file())) return null;
    const { latest } = JSON.parse((0, import_node_fs2.readFileSync)(file(), "utf8"));
    if (!isOlder(current, latest)) return null;
    return `Handoff Hub ${latest} is available (you have ${current}). Tell the user to update: run \`${UPDATE_COMMAND}\` in a terminal, then restart Claude Code.`;
  } catch {
    return null;
  }
}

// src/relay-client.ts
var WS_RETRY_AFTER_MS = 10 * 60 * 1e3;

// src/incoming.ts
var WAIT_TTL_MS = 24 * 60 * 60 * 1e3;
function activeWaits(waits, now = Date.now()) {
  return waits.filter((w) => w.createdAt === void 0 || now - w.createdAt <= WAIT_TTL_MS);
}
var PARTIAL_TTL_MS = 30 * 60 * 1e3;

// plugin/hooks/session-start.ts
function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}
function describeMessage(m) {
  const id = m.question_id ?? m.msg_id;
  return `${sanitizeName(m.type)} ${sanitizeName(id)}`;
}
async function main() {
  const raw = await readStdin();
  const input = JSON.parse(raw);
  const cwd = input.cwd;
  const notice = updateNotice();
  if (!cwd) {
    if (notice) process.stdout.write(`Handoff Hub: ${notice}`);
    return;
  }
  const state = loadState(cwd, resolveHookSessionId(cwd, input.session_id));
  if (!state || Object.keys(state.peers).length === 0) {
    if (notice) process.stdout.write(`Handoff Hub: ${notice}`);
    return;
  }
  const unread = Object.values(state.pending);
  const unreadDesc = unread.map(describeMessage).join(", ");
  const answered = new Set(state.answeredQuestionIds ?? []);
  const openQuestionIds = activeWaits(state.waits).flatMap((w) => w.ids).filter((id) => !answered.has(id)).map(sanitizeName);
  const lines = [
    `Handoff Hub: room with ${Object.values(state.peers).map((p) => sanitizeName(p.name)).join(", ")}, mode ${state.mode}.`,
    `${unread.length} unread${unread.length > 0 ? `: ${unreadDesc}` : ""}.`,
    `Open questions you asked: ${openQuestionIds.length > 0 ? openQuestionIds.join(", ") : "none"}.`,
    "Call inbox() to read."
  ];
  if (notice) lines.push(notice);
  process.stdout.write(lines.join(" "));
}
function flushThenExit() {
  process.stdout.write("", () => process.exit(0));
}
main().then(flushThenExit).catch(flushThenExit);
