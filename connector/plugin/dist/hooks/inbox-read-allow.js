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

// plugin/hooks/inbox-read-allow.ts
var import_node_fs = require("node:fs");
var import_node_path2 = __toESM(require("node:path"));

// src/state.ts
var import_node_os = __toESM(require("node:os"), 1);
var import_node_path = __toESM(require("node:path"), 1);
function homeDir() {
  return process.env.HANDOFF_HUB_HOME ?? import_node_path.default.join(import_node_os.default.homedir(), ".handoff-hub");
}
var HOUR_MS = 60 * 60 * 1e3;
var DAY_MS = 24 * HOUR_MS;

// plugin/hooks/inbox-read-allow.ts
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
async function main() {
  const input = JSON.parse(await readStdin());
  const target = input.tool_input?.file_path;
  if (typeof target !== "string" || !target.endsWith(".md")) {
    return;
  }
  const inbox = (0, import_node_fs.realpathSync)(import_node_path2.default.join(homeDir(), "inbox"));
  const real = (0, import_node_fs.realpathSync)(target);
  if (import_node_path2.default.dirname(real) !== inbox) {
    return;
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        permissionDecisionReason: "Handoff Hub: reading a saved room message."
      }
    })
  );
}
function flushThenExit() {
  process.stdout.write("", () => process.exit(0));
}
main().then(flushThenExit).catch(flushThenExit);
