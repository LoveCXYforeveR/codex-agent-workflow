const http = require("http");
const https = require("https");
const vscode = require("vscode");

const HOST = "127.0.0.1";
const PORT = 19321;
const CHAT_COMMAND = "workbench.action.chat.icube.open";

let server;
let provider = null;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
  };
}

function readBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("request too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      resolve(Buffer.concat(chunks));
    });
    request.on("error", reject);
  });
}

async function readJson(request, maxBytes = 1024 * 1024) {
  const body = await readBody(request, maxBytes);
  return JSON.parse(body.toString("utf8") || "{}");
}

function send(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    ...corsHeaders(),
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  response.end(body);
}

function normalizeBaseUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("baseUrl must use http or https");
  }
  return value.replace(/\/+$/, "");
}

function providerStatus() {
  return {
    configured: Boolean(provider && provider.apiKey),
    baseUrl: provider ? provider.baseUrl : null,
    model: provider ? provider.model : null,
    visionModel: provider ? provider.visionModel : null
  };
}

function upstreamUrl(requestUrl) {
  if (!provider) {
    throw new Error("provider is not configured");
  }
  const incoming = new URL(requestUrl, `http://${HOST}:${PORT}`);
  let pathname = incoming.pathname;
  if (pathname === "/v1") {
    pathname = "";
  } else if (pathname.startsWith("/v1/")) {
    pathname = pathname.slice(3);
  }
  return new URL(provider.baseUrl + pathname + incoming.search);
}

async function proxyProvider(request, response) {
  if (!provider || !provider.apiKey) {
    send(response, 503, { ok: false, error: "provider is not configured" });
    return;
  }
  const body = ["GET", "HEAD"].includes(request.method)
    ? Buffer.alloc(0)
    : await readBody(request, 20 * 1024 * 1024);
  const target = upstreamUrl(request.url);
  const transport = target.protocol === "https:" ? https : http;
  const headers = {
    Accept: request.headers.accept || "application/json",
    Authorization: `Bearer ${provider.apiKey}`
  };
  if (request.headers["content-type"]) {
    headers["Content-Type"] = request.headers["content-type"];
  }
  if (body.length) {
    headers["Content-Length"] = String(body.length);
  }

  await new Promise((resolve) => {
    const upstream = transport.request(target, { method: request.method, headers }, (upstreamResponse) => {
      const responseHeaders = {
        ...corsHeaders(),
        "Content-Type": upstreamResponse.headers["content-type"] || "application/json",
        "Cache-Control": "no-store"
      };
      response.writeHead(upstreamResponse.statusCode || 502, responseHeaders);
      upstreamResponse.pipe(response);
      upstreamResponse.on("end", resolve);
      upstreamResponse.on("error", resolve);
    });
    upstream.setTimeout(120000, () => upstream.destroy(new Error("upstream timeout")));
    upstream.on("error", (error) => {
      if (!response.headersSent) {
        send(response, 502, { ok: false, error: error instanceof Error ? error.message : String(error) });
      } else if (!response.writableEnded) {
        response.end();
      }
      resolve();
    });
    response.on("close", () => {
      if (!response.writableEnded) {
        upstream.destroy();
      }
    });
    if (body.length) {
      upstream.write(body);
    }
    upstream.end();
  });
}

async function waitForCommand(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const commands = await vscode.commands.getCommands(true);
    if (commands.includes(CHAT_COMMAND)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${CHAT_COMMAND} is not available`);
}

async function handle(request, response) {
  if (request.method === "OPTIONS") {
    response.writeHead(204, corsHeaders());
    response.end();
    return;
  }

  if (request.method === "GET" && request.url === "/ping") {
    const commands = await vscode.commands.getCommands(true);
    send(response, 200, {
      ok: true,
      chatCommandAvailable: commands.includes(CHAT_COMMAND),
      workspaceFolders: (vscode.workspace.workspaceFolders || []).map((folder) => folder.uri.fsPath),
      provider: providerStatus()
    });
    return;
  }

  if (request.method === "GET" && request.url === "/provider/status") {
    send(response, 200, { ok: true, ...providerStatus() });
    return;
  }

  if (request.method === "POST" && request.url === "/provider") {
    const payload = await readJson(request);
    if (typeof payload.apiKey !== "string" || payload.apiKey.trim().length < 20) {
      send(response, 400, { ok: false, error: "apiKey is required" });
      return;
    }
    const baseUrl = normalizeBaseUrl(payload.baseUrl || "https://api.deepseek.com/v1");
    provider = {
      apiKey: payload.apiKey.trim(),
      baseUrl,
      model: typeof payload.model === "string" ? payload.model : "deepseek-v4-pro",
      visionModel: typeof payload.visionModel === "string" ? payload.visionModel : "deepseek-flash"
    };
    send(response, 200, { ok: true, ...providerStatus() });
    return;
  }

  if (request.method === "DELETE" && request.url === "/provider") {
    provider = null;
    send(response, 200, { ok: true, configured: false });
    return;
  }

  if (
    (request.method === "POST" && ["/v1/chat/completions", "/chat/completions"].includes(request.url)) ||
    (request.method === "GET" && ["/v1/models", "/models"].includes(request.url))
  ) {
    await proxyProvider(request, response);
    return;
  }

  if (request.method === "POST" && request.url === "/send") {
    const payload = await readJson(request);
    if (typeof payload.query !== "string" || !payload.query.trim()) {
      send(response, 400, { ok: false, error: "query must be a non-empty string" });
      return;
    }
    await waitForCommand();
    const options = {
      keepOpen: true,
      query: payload.query,
      addToChat: false
    };
    if (payload.newChat === true) {
      options.newChat = true;
    }
    await vscode.commands.executeCommand(CHAT_COMMAND, options);
    send(response, 200, {
      ok: true,
      sent: true,
      newChat: options.newChat === true,
      queryLength: payload.query.length
    });
    return;
  }

  send(response, 404, { ok: false, error: "not found" });
}

function activate() {
  server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      send(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    });
  });
  server.listen(PORT, HOST);
}

function deactivate() {
  provider = null;
  if (server) {
    server.close();
    server = undefined;
  }
}

module.exports = { activate, deactivate };
