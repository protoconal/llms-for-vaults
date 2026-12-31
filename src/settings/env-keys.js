const { isOpenRouter } = require("../models/http");
const { isLoopbackHost } = require("../shared/loopback");

const ENV_NAMES = {
  chat: { key: "LLM_CHAT_KEY", url: "LLM_CHAT_URL" },
  embedding: { key: "LLM_EMBEDDING_KEY", url: "LLM_EMBEDDING_URL" },
  chroma: { key: "CHROMA_TOKEN", url: "CHROMA_URL" }
};

function normalizedUrl(value) {
  try { return new URL(value).href.replace(/\/+$/, ""); }
  catch { return null; }
}

function environment() {
  return typeof process !== "undefined" && process.env ? process.env : {};
}

// Environment keys are runtime-only defaults for testing. They are never saved, and each one is sent only to the
// endpoint it was meant for: LLM_*_KEY to the matching LLM_*_URL (or, with no URL set, to a loopback server) and
// OPENROUTER_API_KEY to OpenRouter; CHROMA_TOKEN likewise to CHROMA_URL or a loopback ChromaDB. A URL taken from
// saved settings therefore cannot redirect a key from the environment to another host.
// Returns the variable's name and value, or empty strings.
function environmentCredential(kind, providerUrl, env = environment()) {
  const names = ENV_NAMES[kind];
  const target = normalizedUrl(providerUrl);
  const none = { name: "", value: "" };
  if (!names || !target) return none;
  const configured = env[names.key];
  if (configured) {
    if (env[names.url] ? normalizedUrl(env[names.url]) === target : isLoopbackHost(new URL(target).hostname)) {
      return { name: names.key, value: configured };
    }
  }
  if (kind !== "chroma" && env.OPENROUTER_API_KEY && isOpenRouter(providerUrl)) {
    return { name: "OPENROUTER_API_KEY", value: env.OPENROUTER_API_KEY };
  }
  return none;
}

function environmentKey(kind, providerUrl, env = environment()) {
  return environmentCredential(kind, providerUrl, env).value;
}

module.exports = { environmentCredential, environmentKey };
