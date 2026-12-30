#!/usr/bin/env node
"use strict";

const fs = require("fs");
const http = require("http");

function arg(name, fallback = "") {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const port = Number(arg("--port"));
const pageId = arg("--page-id");
const textFile = arg("--text-file");
const selector = arg("--selector", "[role=textbox]");
const submit = process.argv.includes("--submit");

if (!port || !textFile) {
  console.error("Usage: node cdp-input.js --port <port> --text-file <file> [--selector <css>] [--page-id <id>] [--submit]");
  process.exit(2);
}

function getJson(pathname) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: "127.0.0.1", port, path: pathname, timeout: 5000 }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (error) { reject(error); } });
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", reject);
  });
}

(async () => {
  const pages = await getJson("/json/list");
  const page = pageId ? pages.find((item) => item.id === pageId) : pages.find((item) => item.type === "page");
  if (!page || !page.webSocketDebuggerUrl) throw new Error("No debuggable page found");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message || "CDP error"));
    else resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("WebSocket error")), { once: true });
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const expression = `(() => { const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)})); const el = els.find((item) => item.checkVisibility ? item.checkVisibility({ checkVisibilityCSS: true }) : true); if (!el) return { ok: false }; el.focus(); return { ok: true, tag: el.tagName, role: el.getAttribute("role"), placeholder: el.getAttribute("placeholder") || el.getAttribute("aria-label") || "" }; })()`;
  const focused = await send("Runtime.evaluate", { expression, returnByValue: true });
  const focusInfo = focused.result && focused.result.value;
  if (!focusInfo || !focusInfo.ok) throw new Error("Editable control not found: " + selector);
  const text = fs.readFileSync(textFile, "utf8");
  await send("Input.insertText", { text });
  if (submit) {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  }
  console.log(JSON.stringify({ ok: true, focused: focusInfo, chars: text.length, submitted: submit }, null, 2));
  socket.close();
})().catch((error) => {
  console.error(error && error.message ? error.message : String(error));
  process.exitCode = 1;
});
