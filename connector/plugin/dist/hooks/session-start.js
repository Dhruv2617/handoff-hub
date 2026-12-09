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
  const key = sessionId ? `${cwd}\0${sessionId}` : cwd;
  const hash = (0, import_node_crypto.createHash)("sha256").update(key).digest("hex").slice(0, 16);
  return import_node_path.default.join(sessionsDir(), `${hash}.json`);
}
function parentPid(pid) {
  try {
    const out = (0, import_node_child_process.execFileSync)("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const n = parseInt(out, 10);
    return Number.isNaN(n) ? null : n;
  } catch {
    return null;
  }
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
  return sessionId;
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
function readStateFile(file) {
  if (!(0, import_node_fs.existsSync)(file)) {
    return null;
  }
  try {
    const raw = (0, import_node_fs.readFileSync)(file, "utf8");
    return normaliseState(JSON.parse(raw));
  } catch {
    return null;
  }
}
function loadState(cwd, sessionId) {
  const direct = readStateFile(stateFile(cwd, sessionId));
  if (direct || !sessionId) {
    return direct;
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
function saveState(cwd, state, sessionId) {
  const file = stateFile(cwd, sessionId);
  (0, import_node_fs.mkdirSync)(import_node_path.default.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  (0, import_node_fs.writeFileSync)(tmp, JSON.stringify(state, null, 2), { mode: 384 });
  (0, import_node_fs.renameSync)(tmp, file);
}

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
  return `${m.type} ${id}`;
}
async function main() {
  const raw = await readStdin();
  const input = JSON.parse(raw);
  const cwd = input.cwd;
  if (!cwd) {
    return;
  }
  const state = loadState(cwd, resolveHookSessionId(cwd, input.session_id));
  if (!state || Object.keys(state.peers).length === 0) {
    return;
  }
  const unread = Object.values(state.pending);
  const unreadDesc = unread.map(describeMessage).join(", ");
  const openQuestionIds = state.waits.flatMap((w) => w.ids);
  const lines = [
    `Handoff Hub: room with ${Object.values(state.peers).map((p) => p.name).join(", ")}, mode ${state.mode}.`,
    `${unread.length} unread${unread.length > 0 ? `: ${unreadDesc}` : ""}.`,
    `Open questions you asked: ${openQuestionIds.length > 0 ? openQuestionIds.join(", ") : "none"}.`,
    "Call inbox() to read."
  ];
  process.stdout.write(lines.join(" "));
}
main().then(() => process.exit(0)).catch(() => process.exit(0));
