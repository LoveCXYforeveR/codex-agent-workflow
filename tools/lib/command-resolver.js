"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function resolveCommand(name) {
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  const candidates = path.extname(name) ? [name] : extensions.map((extension) => name + extension.toLowerCase());
  for (const directory of (process.env.PATH || "").split(path.delimiter)) {
    if (!directory) continue;
    for (const candidate of candidates) {
      const resolved = path.join(directory, candidate);
      try {
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
      } catch (_) {}
    }
  }
  if (process.platform === "win32") {
    const located = spawnSync("where.exe", [name], { encoding: "utf8", timeout: 5000, windowsHide: true });
    const first = String(located.stdout || "").split(/\r?\n/).map((item) => item.trim()).find(Boolean);
    if (first) return first;
  }
  return "";
}

module.exports = { resolveCommand };
