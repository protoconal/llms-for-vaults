#!/usr/bin/env node
// Development/testing proxy that exposes a minimal loopback Ollama-compatible endpoint
// (/api/show and /api/chat) backed by OpenRouter using OPENROUTER_API_KEY.
// WARNING: Sends DLP inspection payloads to OpenRouter. Use only with synthetic test data.
//
// Usage:
//   node --env-file=.env scripts/dlp-openrouter-proxy.js [--port <port>]
//   node --env-file=.env scripts/dlp-openrouter-proxy.js --run-test
const http = require("node:http");
const { spawn } = require("node:child_process");

const MAX_BODY_BYTES = 1024 * 1024;
const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("Request body exceeds 1 MiB limit."));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function parseArgs(argv) {
  const options = { port: 0, runTest: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--run-test") options.runTest = true;
    else if (arg === "--port" && i + 1 < argv.length) {
      const port = Number(argv[++i]);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port: ${argv[i]}`);
      }
      options.port = port;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function createProxyServer({ apiKey, model }) {
  return http.createServer(async (req, res) => {
    try {
      const raw = await readBody(req);
      let body = {};
      if (raw) {
        try { body = JSON.parse(raw); }
        catch {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }
      }
      if (req.method === "POST" && req.url === "/api/show") {
        sendJson(res, 200, {
          modified_at: "2026-01-01T00:00:00Z",
          model_info: { "dev.openrouter.proxy": true }
        });
        return;
      }
      if (req.method === "POST" && req.url === "/api/chat") {
        const upstream = await fetch(OPENROUTER_CHAT_URL, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify({
            model,
            messages: body.messages,
            temperature: body.options?.temperature ?? 0,
            max_tokens: body.options?.num_predict ?? 256,
            provider: { zdr: true },
            response_format: { type: "json_object" }
          })
        });
        if (!upstream.ok) {
          sendJson(res, upstream.status, { error: `OpenRouter HTTP ${upstream.status}` });
          return;
        }
        const data = await upstream.json();
        const choice = data.choices?.[0];
        sendJson(res, 200, {
          done: true,
          done_reason: choice?.finish_reason || "stop",
          message: { role: "assistant", content: choice?.message?.content ?? "" }
        });
        return;
      }
      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { error: error.message || "Proxy error" });
    }
  });
}

function main() {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.error("OPENROUTER_API_KEY is required.");
    process.exit(1);
  }
  const model = process.env.OPENROUTER_CHAT_MODEL || "openai/gpt-4o-mini";
  const options = parseArgs(process.argv.slice(2));
  const server = createProxyServer({ apiKey, model });

  server.listen(options.port, "127.0.0.1", () => {
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}`;
    console.error(`[dev proxy] WARNING: forwarding DLP payloads to OpenRouter (${model}). Synthetic data only.`);
    console.log(url);
    if (!options.runTest) return;
    const child = spawn(process.execPath, ["--test", "test/models/ollama-dlp.live.js"], {
      stdio: "inherit",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        OLLAMA_DLP_LIVE: "1",
        OLLAMA_DLP_URL: url
      }
    });
    child.on("error", error => {
      console.error(`Failed to start test runner: ${error.message}`);
      server.close(() => process.exit(1));
    });
    child.on("close", code => {
      server.close(() => process.exit(code ?? 1));
    });
  });

  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) {
  try { main(); }
  catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { createProxyServer };
