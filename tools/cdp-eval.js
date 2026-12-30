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
const exprFile = arg("--expr-file");
const defaultProbe = `JSON.stringify((() => {
  const clean = (value, max = 100) => String(value || "").replace(/\\s+/g, " ").trim().slice(0, max);
  let pathname = "";
  try { pathname = location.protocol === "file:" ? location.pathname : new URL(location.href).pathname; } catch (_) {}
  const controls = Array.from(document.querySelectorAll("button,[role=button],input,textarea,select,[contenteditable=true]"))
    .filter((el) => el.checkVisibility ? el.checkVisibility({ checkVisibilityCSS: true }) : true)
    .slice(0, 50)
    .map((el) => ({ tag: el.tagName.toLowerCase(), role: el.getAttribute("role") || "", label: clean(el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || el.innerText || el.value), disabled: Boolean(el.disabled) }));
  return {
    title: clean(document.title, 140),
    pathname,
    readyState: document.readyState,
    text: clean(document.body ? document.body.innerText : "", 900),
    controlCount: document.querySelectorAll("button,[role=button],input,textarea,select,[contenteditable=true]").length,
    controls
  };
})())`;

if (!Number.isInteger(port) || port <= 0) {
  console.error("Usage: node cdp-eval.js --port <port> [--page-id <id>] [--expr-file <file>]");
  process.exit(2);
}

const expression = exprFile ? fs.readFileSync(exprFile, "utf8") : defaultProbe;

function getJson(pathname) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: "127.0.0.1", port, path: pathname, timeout: 5000 }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch (error) { reject(error); }
      });
    });
    request.on("timeout", () => request.destroy(new Error("CDP HTTP timeout")));
    request.on("error", reject);
  });
}

(async () => {
  const pages = await getJson("/json/list");
  const page = pageId ? pages.find((item) => item.id === pageId) : pages.find((item) => item.type === "page");
  if (!page || !page.webSocketDebuggerUrl) throw new Error("No debuggable page found");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP WebSocket timeout")), 8000);
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { expression, returnByValue: true, awaitPromise: true }
      }));
    });
    socket.addEventListener("message", (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.id !== 1) return;
        clearTimeout(timer);
        if (message.error) return reject(new Error(message.error.message || "CDP error"));
        if (message.result && message.result.exceptionDetails) {
          return reject(new Error(message.result.exceptionDetails.text || "Evaluation failed"));
        }
        resolve(message.result && message.result.result ? message.result.result.value : null);
      } catch (error) { reject(error); }
    });
    socket.addEventListener("error", () => reject(new Error("CDP WebSocket error")));
  });
  try { socket.close(); } catch (_) {}
  if (typeof result === "string") {
    try { console.log(JSON.stringify(JSON.parse(result), null, 2)); }
    catch (_) { console.log(result); }
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
})().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exitCode = 1;
});
