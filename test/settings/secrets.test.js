const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const mocks = { obsidian: createObsidianMock() };
const { chromaCredential, clearProviderSecret, matchingSecrets, migrateCredentials, normalizeOrder, persistableSettings,
  providerCredential, providerSecretId, refreshCredentials, settingSecretId } = requireWithMocks("src/settings/secrets", mocks);
const { environmentKey } = requireWithMocks("src/settings/env-keys", mocks);
const { applyModelSelection, migrateModelProviders } = requireWithMocks("src/settings/model-providers", mocks);

function appWithSecrets(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    secretStorage: {
      getSecret: id => values.has(id) ? values.get(id) : null,
      setSecret: (id, value) => { values.set(id, value); }
    }
  };
}

const provider = (overrides = {}) => ({ id: "AAAA-1111", name: "P", type: "openai", url: "https://example.com/v1",
  chatModels: ["m"], embeddingModels: ["e"], ...overrides });

test("credentials come from the first ranked source with a value, globally or per provider", () => {
  const app = appWithSecrets({ "my-openai": "from-keychain" });
  const settings = { credentialOrder: ["vault", "obsidian", "environment"] };
  const target = provider({ secretName: "my-openai", vaultKey: "from-vault", credentialOrder: null });
  assert.deepEqual(providerCredential(app, settings, target, "chat"), { source: "vault", value: "from-vault", detail: "" });
  settings.credentialOrder = ["obsidian", "vault"];
  assert.deepEqual(providerCredential(app, settings, target, "chat"), { source: "obsidian", value: "from-keychain", detail: "my-openai" });
  target.credentialOrder = ["vault", "obsidian", "environment"];
  assert.equal(providerCredential(app, settings, target, "chat").source, "vault", "a provider override replaces the global order");
  target.vaultKey = "";
  assert.equal(providerCredential(app, settings, target, "chat").source, "obsidian", "empty sources are skipped");
  assert.equal(providerCredential({}, settings, target, "chat").source, "", "no secret storage, no Keychain source");
  assert.deepEqual(normalizeOrder(["environment", "bogus", "environment"]), ["environment", "vault", "obsidian"]);
  assert.equal(chromaCredential(app, { chromaSecretName: "my-openai", chromaVaultToken: "", chromaCredentialOrder: null,
    chromaUrl: "http://127.0.0.1:8000" }).value, "from-keychain");
});

test("saving never writes the Keychain, so secrets edited in Obsidian are kept; vault keys stay in data.json", () => {
  const app = appWithSecrets({ "my-openai": "edited-in-obsidian" });
  const settings = { chatKey: "stale", embeddingKey: "stale", chromaToken: "resolved", chromaVaultToken: "vault-chroma",
    modelProviders: [provider({ secretName: "my-openai", vaultKey: "vault-key", key: "legacy" })] };
  const saved = persistableSettings(settings);
  assert.deepEqual([...app.values.entries()], [["my-openai", "edited-in-obsidian"]]);
  for (const field of ["chatKey", "embeddingKey", "chromaToken"]) assert.equal(field in saved, false);
  assert.equal("key" in saved.modelProviders[0], false);
  assert.equal(saved.modelProviders[0].vaultKey, "vault-key");
  assert.equal(saved.chromaVaultToken, "vault-chroma");
  const live = { ...settings, credentialOrder: ["obsidian"], chatSelection: { providerId: "AAAA-1111" } };
  refreshCredentials(live, app);
  assert.equal(live.chatKey, "edited-in-obsidian");
});

test("migration moves plaintext keys to the Keychain, adopts existing entries and drops the plaintext", () => {
  const app = appWithSecrets({ [providerSecretId({ id: "p1" })]: "from-store", [providerSecretId({ id: "p3" })]: "kept" });
  const settings = { chromaToken: "chroma-old", modelProviders: [provider({ id: "p1" }), provider({ id: "p2", key: "old-plaintext" }),
    provider({ id: "p3", key: "stale-plaintext" }), provider({ id: "p4" })] };
  assert.equal(migrateCredentials(settings, app), true);
  assert.deepEqual(settings.modelProviders.map(item => item.secretName),
    [providerSecretId({ id: "p1" }), providerSecretId({ id: "p2" }), providerSecretId({ id: "p3" }), ""]);
  assert.equal(app.values.get(providerSecretId({ id: "p2" })), "old-plaintext");
  assert.equal(app.values.get(providerSecretId({ id: "p3" })), "kept", "an existing Keychain value is not overwritten");
  assert.equal(settings.modelProviders.some(item => "key" in item), false);
  assert.equal(settings.chromaSecretName, settingSecretId("chromaToken"));
  assert.equal(app.values.get(settingSecretId("chromaToken")), "chroma-old");
  assert.equal(JSON.stringify(persistableSettings(settings)).includes("plaintext"), false);
  assert.equal(migrateCredentials(persistableSettings(settings), app), false, "a migrated data.json needs no further save");
});

test("without secret storage, legacy plaintext keys become vault keys", () => {
  const settings = { chromaToken: "t", modelProviders: [provider({ key: "sk" })] };
  assert.equal(migrateCredentials(settings, {}), true);
  assert.equal(settings.modelProviders[0].vaultKey, "sk");
  assert.equal(settings.modelProviders[0].secretName, "");
  assert.equal(settings.chromaVaultToken, "t");
});

test("Keychain entries matching a provider are suggested, never used automatically", () => {
  const app = appWithSecrets({ "openai-key": "a", "anthropic": "b", "openai-empty": "", [providerSecretId({ id: "x" })]: "c" });
  app.secretStorage.listSecrets = () => [...app.values.keys()];
  const openai = provider({ url: "https://api.openai.com/v1", name: "Work", secretName: "" });
  assert.deepEqual(matchingSecrets(app, openai), ["openai-key"]);
  assert.equal(providerCredential(app, { credentialOrder: ["obsidian"] }, openai, "chat").value, "");
  assert.deepEqual(matchingSecrets(app, { ...openai, secretName: "openai-key" }), [], "the chosen entry is not suggested again");
});

test("removing a provider blanks only the Keychain entry the plugin created and nothing else uses", () => {
  const id = providerSecretId({ id: "p1" });
  const app = appWithSecrets({ [id]: "k", "mine": "m" });
  clearProviderSecret(app, provider({ id: "p1", secretName: "mine" }), { modelProviders: [] });
  assert.equal(app.values.get("mine"), "m");
  clearProviderSecret(app, provider({ id: "p1", secretName: id }), { modelProviders: [provider({ id: "p2", secretName: id })] });
  assert.equal(app.values.get(id), "k");
  clearProviderSecret(app, provider({ id: "p1", secretName: id }), { modelProviders: [] });
  assert.equal(app.values.get(id), "");
});

test("environment keys apply only to the endpoint they were meant for", () => {
  const env = { LLM_CHAT_KEY: "chat-env", LLM_CHAT_URL: "https://llm.example/v1/", OPENROUTER_API_KEY: "or-env",
    LLM_EMBEDDING_KEY: "embed-env" };
  assert.equal(environmentKey("chat", "https://llm.example/v1", env), "chat-env");
  assert.equal(environmentKey("chat", "https://attacker.example/v1", env), "");
  assert.equal(environmentKey("chat", "https://openrouter.ai/api/v1", env), "or-env");
  assert.equal(environmentKey("chat", "https://openrouter.ai.attacker.example/api/v1", env), "");
  // With no URL configured, a key goes only to a loopback server.
  assert.equal(environmentKey("embedding", "http://127.0.0.1:11434", env), "embed-env");
  assert.equal(environmentKey("embedding", "https://remote.example/v1", env), "");
  assert.equal(environmentKey("chat", "not a url", env), "");
  assert.equal(environmentKey("chroma", "http://127.0.0.1:8000", { CHROMA_TOKEN: "c", OPENROUTER_API_KEY: "or" }), "c");
  assert.equal(environmentKey("chroma", "https://openrouter.ai/api/v1", { OPENROUTER_API_KEY: "or" }), "");
});

test("selected providers get their stored key, falling back to the environment, and never persist the fallback", () => {
  const original = { ...process.env };
  process.env.OPENROUTER_API_KEY = "or-env";
  try {
    const settings = { chatProvider: "openai", chatUrl: "https://openrouter.ai/api/v1", chatModel: "m", chatKey: "",
      embeddingProvider: "ollama", embeddingUrl: "http://127.0.0.1:11434", embeddingModel: "e", embeddingKey: "" };
    migrateModelProviders(settings);
    applyModelSelection(settings, "chat");
    applyModelSelection(settings, "embedding");
    assert.equal(settings.chatKey, "or-env");
    assert.equal(settings.embeddingKey, "");
    assert.equal(JSON.stringify(persistableSettings(settings)).includes("or-env"), false);
    settings.modelProviders[0].vaultKey = "own-key";
    applyModelSelection(settings, "chat");
    assert.equal(settings.chatKey, "own-key");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  }
});

test("model discovery falls back to the embedding environment key when no chat key applies", t => {
  const original = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  });
  for (const name of ["LLM_CHAT_KEY", "LLM_CHAT_URL", "OPENROUTER_API_KEY"]) delete process.env[name];
  process.env.LLM_EMBEDDING_KEY = "embed-env";
  process.env.LLM_EMBEDDING_URL = "https://example.com/v1";
  const target = provider({ credentialOrder: null });
  const settings = { credentialOrder: ["vault", "obsidian", "environment"] };
  assert.equal(providerCredential({}, settings, target, "chat").value, "", "chat requests get no embedding key");
  assert.deepEqual(providerCredential({}, settings, target), { source: "environment", value: "embed-env", detail: "LLM_EMBEDDING_KEY" });
});
