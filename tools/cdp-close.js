#!/usr/bin/env node
"use strict";

const http = require("http");
const port = Number(process.argv[2]);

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
  const info = await getJson("/json/version");
  const socket = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch (_) {}
      resolve();
    };
    const timer = setTimeout(() => reject(new Error("timeout")), 8000);
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ id: 1, method: "Browser.close" }));
      setTimeout(finish, 1500);
    });
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id === 1) finish();
    });
    socket.addEventListener("close", finish);
    socket.addEventListener("error", () => reject(new Error("websocket error")));
  });
  console.log(JSON.stringify({ ok: true, port }));
})().catch((error) => {
  console.error(error && error.message ? error.message : String(error));
  process.exitCode = 1;
});
