"use strict";

const fs = require("fs");
const path = require("path");
const { StringDecoder } = require("string_decoder");
const { randomBytes } = require("crypto");

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const RETAIN_CHARS = 4096;

function redactText(value) {
  return String(value || "")
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "<REDACTED_PRIVATE_KEY>")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "<REDACTED_JWT>")
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g, "<REDACTED_TOKEN>")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, "$1<REDACTED_TOKEN>")
    .replace(/(--(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|authorization)\s+)[^\s"']+/gi, "$1<REDACTED_TOKEN>")
    .replace(/((?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)\s*[:=]\s*["']?)[^"'\s,;}]{6,}/gi, "$1<REDACTED_TOKEN>");
}

function sanitizeValue(value, depth = 0) {
  if (depth > 12) return "<MAX_DEPTH>";
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = /^(?:api[_-]?key|authorization|password|secret|(?:(?:access|refresh|auth|id)[_-]?)?token)$/i.test(key)
        ? "<REDACTED_TOKEN>"
        : sanitizeValue(item, depth + 1);
    }
    return output;
  }
  return value;
}

function sanitizeArgs(args) {
  let redactNext = false;
  return args.map((argument) => {
    if (redactNext) {
      redactNext = false;
      return "<REDACTED_TOKEN>";
    }
    if (/^--(?:api[-_]?key|access[-_]?token|refresh[-_]?token|lease|token|secret|password|authorization|summary|next-action|question|evidence|reason|command|label)$/i.test(argument)) {
      redactNext = true;
      return argument;
    }
    return redactText(argument).slice(0, 500);
  });
}

function rotateFile(file, maxBytes = DEFAULT_MAX_BYTES, copies = 2) {
  try {
    if (fs.statSync(file).size < maxBytes) return false;
  } catch (_) {
    return false;
  }
  for (let index = copies; index >= 1; index--) {
    const target = `${file}.${index}`;
    const source = index === 1 ? file : `${file}.${index - 1}`;
    try {
      if (fs.existsSync(target)) fs.unlinkSync(target);
      if (fs.existsSync(source)) fs.renameSync(source, target);
    } catch (_) {
      return false;
    }
  }
  return true;
}

function sanitizeExistingLog(file) {
  try {
    const stats = fs.statSync(file);
    if (!stats.isFile() || stats.size === 0 || stats.size > 64 * 1024 * 1024) return false;
    const original = fs.readFileSync(file, "utf8");
    const sanitized = redactText(original);
    if (sanitized === original) return false;
    const temporary = `${file}.${process.pid}.${Date.now()}.sanitize.tmp`;
    fs.writeFileSync(temporary, sanitized, "utf8");
    fs.renameSync(temporary, file);
    return true;
  } catch (_) {
    return false;
  }
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", "utf8");
  const transient = new Set(["EPERM", "EACCES", "EBUSY"]);
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(temporary, file);
      return;
    } catch (error) {
      if (!transient.has(error && error.code) || attempt === 5) {
        try { fs.unlinkSync(temporary); } catch (_) {}
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}

function appendJsonLine(file, value, maxBytes = DEFAULT_MAX_BYTES) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  rotateFile(file, maxBytes, 2);
  fs.appendFileSync(file, JSON.stringify(sanitizeValue(value)) + "\n", "utf8");
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

function createSanitizedLogWriter(file) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const append = (value) => {
    if (!value) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, redactText(value), "utf8");
  };
  return {
    write(chunk) {
      pending += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
      if (pending.length <= RETAIN_CHARS) return;
      const emitLength = pending.length - RETAIN_CHARS;
      append(pending.slice(0, emitLength));
      pending = pending.slice(emitLength);
    },
    end() {
      pending += decoder.end();
      append(pending);
      pending = "";
    }
  };
}

module.exports = {
  appendJsonLine,
  atomicWriteJson,
  createSanitizedLogWriter,
  isPidAlive,
  redactText,
  rotateFile,
  sanitizeExistingLog,
  sanitizeArgs,
  sanitizeValue
};
