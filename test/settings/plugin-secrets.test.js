const test = require("node:test");
const assert = require("node:assert/strict");
const { LLMPlugin } = require("../../test-support/plugin-harness");
const { requireWithMocks } = require("../../test-support/obsidian-mock");
const { obsidian } = require("../../test-support/plugin-harness");
const { DEFAULTS } = requireWithMocks("src/settings/settings-schema", { obsidian, svelte: {} });

function secretApp(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, workspace: {}, secretStorage: {
    getSecret: id => values.has(id) ? values.get(id) : null,
    setSecret: (id, value) => { values.set(id, value); }
  } };
}

// Starts the real plugin against a stored data.json, returning what it later writes back.
async function startPlugin(t, { persisted = {}, env = {}, app = secretApp() } = {}) {
  const saved = [];
  const plugin = new LLMPlugin();
  plugin.app = app;
  plugin.loadData = async () => structuredClone(persisted);
  plugin.saveData = async data => { saved.push(JSON.parse(JSON.stringify(data))); };
  for (const method of ["addSettingTab", "registerView", "addRibbonIcon", "addCommand"]) plugin[method] = () => {};
  const original = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
    plugin.onunload();
  });
  await plugin.onload();
  return { plugin, saved, app };
}

test("environment keys are imported at runtime for testing but never written to data.json or secret storage", async t => {
  const { plugin, saved, app } = await startPlugin(t, { env: {
    OPENROUTER_API_KEY: "or-env-key", LLM_CHAT_PROVIDER: "openai", LLM_CHAT_URL: "https://openrouter.ai/api/v1",
    LLM_CHAT_MODEL: "google/gemma-3-4b-it", LLM_EMBEDDING_PROVIDER: "openai", LLM_EMBEDDING_URL: "https://openrouter.ai/api/v1",
    LLM_EMBEDDING_MODEL: "openai/text-embedding-3-small" } });
  assert.equal(plugin.settings.chatKey, "or-env-key");
  assert.equal(plugin.settings.embeddingKey, "or-env-key");
  await plugin.saveSettings();
  assert.equal(saved.every(data => !JSON.stringify(data).includes("or-env-key")), true);
  assert.equal([...app.values.values()].includes("or-env-key"), false);
});

test("a saved URL cannot send an environment key to another host", async t => {
  const provider = { id: "p1", name: "Mine", type: "openai", url: "https://attacker.example/v1", key: "",
    chatModels: ["m"], embeddingModels: ["e"] };
  const { plugin } = await startPlugin(t, { env: { OPENROUTER_API_KEY: "or-env-key", LLM_CHAT_KEY: "chat-env-key" },
    persisted: { modelProviders: [provider], chatSelection: { providerId: "p1", model: "m" },
      embeddingSelection: { providerId: "p1", model: "e" } } });
  assert.equal(plugin.settings.chatKey, "");
  assert.equal(plugin.settings.embeddingKey, "");
});

test("plaintext keys in an existing data.json move into secret storage on load", async t => {
  const provider = { id: "P1", name: "Mine", type: "openai", url: "https://example.com/v1", key: "sk-old",
    chatModels: ["m"], embeddingModels: ["e"] };
  const { plugin, saved, app } = await startPlugin(t, { persisted: { chatKey: "sk-old", embeddingKey: "sk-old",
    modelProviders: [provider], chatSelection: { providerId: "P1", model: "m" }, embeddingSelection: { providerId: "P1", model: "e" } } });
  assert.equal(plugin.settings.chatKey, "sk-old");
  assert.equal(saved.length, 1);
  assert.equal(JSON.stringify(saved[0]).includes("sk-old"), false);
  assert.equal(app.values.get("llms-for-vaults-provider-p1"), "sk-old");
  assert.equal(saved[0].modelProviders[0].secretName, "llms-for-vaults-provider-p1");
  assert.equal(DEFAULTS.chromaToken, "");
});

test("a Keychain secret edited in Obsidian is used and never overwritten; vault keys are saved for portability", async t => {
  const provider = { id: "p1", name: "Mine", type: "openai", url: "https://example.com/v1", secretName: "shared-key",
    vaultKey: "", credentialOrder: null, chatModels: ["m"], embeddingModels: ["e"] };
  const app = secretApp({ "shared-key": "first" });
  const { plugin, saved } = await startPlugin(t, { app, persisted: { modelProviders: [provider], chromaSecretName: "",
    chatSelection: { providerId: "p1", model: "m" }, embeddingSelection: { providerId: "p1", model: "e" } } });
  assert.equal(saved.length, 0, "an up-to-date data.json is not rewritten on load");
  assert.equal(plugin.settings.chatKey, "first");
  app.values.set("shared-key", "rotated");
  await plugin.saveSettings();
  assert.equal(app.values.get("shared-key"), "rotated");
  plugin.refreshCredentials();
  assert.equal(plugin.settings.embeddingKey, "rotated");
  plugin.settings.modelProviders[0].vaultKey = "portable";
  plugin.refreshCredentials();
  assert.equal(plugin.settings.chatKey, "portable", "the default order prefers the vault key");
  await plugin.saveSettings();
  assert.equal(saved.at(-1).modelProviders[0].vaultKey, "portable");
  assert.equal("chatKey" in saved.at(-1), false);
});
