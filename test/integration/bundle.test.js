const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

test("built plugin bundle loads and constructs with the Obsidian mock", () => {
  const obsidian = createObsidianMock({
    Platform: { isDesktopApp: true },
    requestUrl: async () => ({ status: 200, json: {} })
  });
  const LLMPlugin = requireWithMocks("main.js", { obsidian });
  const plugin = new LLMPlugin();
  assert.equal(plugin.constructor.name, "LLMPlugin");
});

function loadSourcePlugin(obsidian) {
  return requireWithMocks("src/main", {
    obsidian,
    svelte: {},
    "./StoragePanel.svelte": {},
    "./ChatManagerPanel.svelte": {},
    "./ChatSessionsPanel.svelte": {},
    "./SkillsPanel.svelte": {}
  });
}

function attachPluginHost(plugin, { data = {}, withRegister = true } = {}) {
  const cleanups = [];
  const intervals = [];
  const readyCallbacks = [];
  plugin.app = {
    vault: { configDir: ".obsidian" },
    workspace: {
      onLayoutReady: cb => readyCallbacks.push(cb)
    }
  };
  plugin.loadData = async () => data;
  plugin.saveData = async () => {};
  plugin.registerEvent = () => {};
  plugin.registerView = () => {};
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.registerInterval = id => { intervals.push(id); id?.unref?.(); };
  if (withRegister) plugin.register = fn => cleanups.push(fn);
  return { cleanups, intervals, readyCallbacks };
}

test("onload isolates DEFAULTS, survives stale model selections, registers timeout cleanup, and onunload clears secrets", async t => {
  const obsidian = createObsidianMock({ Platform: { isDesktopApp: false } });
  obsidian.Notice.messages = [];
  const { DEFAULTS } = requireWithMocks("src/settings/settings-schema", { obsidian, svelte: {} });
  const origPiiPattern = DEFAULTS.piiRules[0].pattern;
  const origOrderLen = DEFAULTS.credentialOrder.length;
  const origAskPolicy = DEFAULTS.toolPolicies.ask_user;

  const LLMPlugin = loadSourcePlugin(obsidian);
  const plugin = new LLMPlugin();
  const host = attachPluginHost(plugin, {
    data: {
      modelProviders: [{ id: "p1", name: "P1", type: "ollama", url: "http://127.0.0.1:11434", chatModels: ["m1"], embeddingModels: ["e1"] }],
      chatSelection: { providerId: "missing", model: "gone" },
      embeddingSelection: { providerId: "p1", model: "gone" },
      vectorStore: "local"
    }
  });

  await plugin.onload();
  t.after(() => plugin.onunload());

  assert.equal(obsidian.Notice.messages.filter(m => /model selection could not be applied/i.test(m)).length, 2);

  plugin.settings.piiRules[0].pattern = "mutated";
  plugin.settings.credentialOrder.push("mutated");
  plugin.settings.toolPolicies.ask_user = "deny";
  assert.equal(DEFAULTS.piiRules[0].pattern, origPiiPattern);
  assert.equal(DEFAULTS.credentialOrder.length, origOrderLen);
  assert.equal(DEFAULTS.toolPolicies.ask_user, origAskPolicy);

  for (const cb of host.readyCallbacks) cb();
  assert.equal(host.intervals.length, 1, "only setInterval uses registerInterval when register exists");
  assert.equal(host.cleanups.length, 1, "startup setTimeout uses register cleanup");
  for (const fn of host.cleanups) fn();
  for (const id of host.intervals) clearInterval(id);

  let lockCalls = 0;
  const realLock = plugin.vaultEncryption.lock.bind(plugin.vaultEncryption);
  plugin.vaultEncryption.lock = () => { lockCalls++; return realLock(); };
  plugin.settings.chatKey = "chat-secret";
  plugin.settings.embeddingKey = "embed-secret";
  plugin.settings.chromaToken = "chroma-secret";
  plugin.onunload();
  assert.equal(lockCalls, 1);
  assert.equal(plugin.settings.chatKey, "");
  assert.equal(plugin.settings.embeddingKey, "");
  assert.equal(plugin.settings.chromaToken, "");
});

test("onload falls back to registerInterval for startup timeout when register is absent", async t => {
  const obsidian = createObsidianMock({ Platform: { isDesktopApp: false } });
  const LLMPlugin = loadSourcePlugin(obsidian);
  const plugin = new LLMPlugin();
  const host = attachPluginHost(plugin, { data: { vectorStore: "local" }, withRegister: false });
  await plugin.onload();
  t.after(() => {
    for (const id of host.intervals) { clearInterval(id); clearTimeout(id); }
    plugin.onunload();
  });
  for (const cb of host.readyCallbacks) cb();
  assert.equal(host.intervals.length, 2);
});
