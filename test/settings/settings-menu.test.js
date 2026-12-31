const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const externalLinks = [];

class Setting {
  constructor() { this.descEl = {}; Setting.instances.push(this); }
  setName(name) { this.name = name; return this; }
  setDesc(description) { this.description = description; return this; }
  setHeading() { return this; }
  addDropdown(callback) {
    const dropdown = {
      selectEl: { setAttribute() {} },
      addOption() { return this; },
      setValue(value) { this.value = value; return this; },
      getValue() { return this.value; },
      onChange(change) { this.change = value => change(this.setValue(value).value); return this; }
    };
    callback(dropdown);
    this.dropdown = dropdown;
    return this;
  }
  addButton(callback) {
    const button = {
      setButtonText(text) { this.text = text; return this; },
      onClick(click) { this.click = click; return this; }
    };
    callback(button);
    this.button = button;
    return this;
  }
  addToggle(callback) {
    const toggle = {
      setValue(value) { this.value = value; return this; },
      onChange(change) { this.change = change; return this; }
    };
    callback(toggle);
    this.toggle = toggle;
    return this;
  }
}
Setting.instances = [];

const obsidian = createObsidianMock({
  PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; } },
  openExternal: url => externalLinks.push(url),
  Setting
});
const { LLMSettings } = requireWithMocks("src/settings/settings", {
  obsidian,
  "../models/client": { ModelClient: class {} },
  "../tools/tool-catalog": { getToolDefinitions: () => [] },
  "../policy/tool-policy": { getToolPolicy: () => "ask" },
  "../policy/policy-values": { toolPolicyOrAsk: () => "ask" },
  svelte: { mount: () => {}, unmount: () => {} },
  "./StoragePanel.svelte": { default: {} },
  "./providers-panel": { providersTab: () => {}, modelSelector: () => {} },
  "./server-panel": { serverPanel: () => {} },
  "./mcp-panel": { mcpClientPanel: () => {} },
  "./privacy-panel": { privacyPanel: () => {} },
  "./controls": { addPolicyOptions: () => {} },
  "./secrets": { secureStorageAvailable: () => true },
  "../shared/loopback": { isLoopbackHost: () => true },
  "../vault/file-text": { configureOcr: () => {} }
});

function container() {
  return {
    empty() {},
    addClass() {},
    createEl() { return { onclick: null }; },
    createDiv() { return container(); }
  };
}

test("Panels settings page opens the main workspace panels", () => {
  Setting.instances = [];
  externalLinks.length = 0;
  const opened = [];
  const plugin = {
    settings: {},
    openChat: () => opened.push("chat"),
    openJobs: () => opened.push("jobs"),
    openChatSessions: () => opened.push("sessions")
  };
  const settings = new LLMSettings({ vault: {} }, plugin);
  settings.containerEl = container();
  settings.display();

  const buttons = Setting.instances.filter(setting => setting.button);
  assert.deepEqual(buttons.map(setting => setting.name), [
    "Chat", "Indexing / Embeddings Queue", "Chats", "Report an issue"
  ]);
  buttons.slice(0, 3).forEach(setting => setting.button.click());
  assert.deepEqual(opened, ["chat", "jobs", "sessions"]);
  buttons[3].button.click();
  assert.deepEqual(externalLinks, [
    "https://github.com/protoconal/llms-for-vaults/issues/new?template=bug_report.yml"
  ]);
});

test("the Panels text size is saved before refreshing views and restored if saving fails", async () => {
  Setting.instances = [];
  obsidian.Notice.messages.length = 0;
  const saved = [];
  const shown = [];
  const plugin = {
    settings: { panelTextSize: 100 },
    async saveSettings() { saved.push(this.settings.panelTextSize); },
    refreshPanelTextSize() { shown.push(this.settings.panelTextSize); }
  };
  new LLMSettings({ vault: {} }, plugin).panelsTab(container());
  const { dropdown } = Setting.instances.find(setting => setting.name === "Text size");
  await dropdown.change("85");
  assert.deepEqual(saved, [85]);
  assert.deepEqual(shown, [85]);

  plugin.saveSettings = async () => { throw new Error("storage unavailable"); };
  await dropdown.change("150");
  assert.equal(plugin.settings.panelTextSize, 85);
  assert.equal(dropdown.value, "85");
  assert.deepEqual(shown, [85]);
  assert.match(obsidian.Notice.messages[0], /storage unavailable/);
});

test("new chat navigation setting is enabled by default and persisted", async () => {
  Setting.instances = [];
  let saved;
  const plugin = { settings: {}, async saveSettings() { saved = this.settings.openNewChat; } };
  const settings = new LLMSettings({ vault: {} }, plugin);
  settings.toggle(container(), "Open newly created chats", "", "openNewChat");
  const toggle = Setting.instances[0].toggle;
  assert.equal(toggle.value, true);
  await toggle.change(false);
  assert.equal(saved, false);
});

test("embedding connection test runs regex PII check on remote endpoints even when DLP is disabled", async () => {
  const path = require("node:path");
  const settingsPath = path.resolve("src/settings/settings.js");
  const privacyPath = path.resolve("src/retrieval/embedding-privacy.js");
  const savedSettingsModule = require.cache[settingsPath];
  const savedPrivacyModule = require.cache[privacyPath];
  delete require.cache[settingsPath];
  delete require.cache[privacyPath];

  const embedCalls = [];
  const prompts = [];
  const localSettings = [];
  class TestSetting {
    constructor() { this.descEl = {}; localSettings.push(this); }
    setName(name) { this.name = name; return this; }
    setDesc(description) { this.description = description; return this; }
    setHeading() { return this; }
    addButton(callback) {
      const button = {
        setButtonText(text) { this.text = text; return this; },
        setDisabled(disabled) { this.disabled = disabled; return this; },
        onClick(click) { this.click = click; return this; }
      };
      callback(button);
      this.button = button;
      return this;
    }
  }
  const localObsidian = createObsidianMock({
    PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; } },
    Setting: TestSetting
  });
  let SettingsClass;
  try {
    ({ LLMSettings: SettingsClass } = requireWithMocks("src/settings/settings", {
      obsidian: localObsidian,
      "../models/client": {
        ModelClient: class {
          async embed(texts) {
            embedCalls.push(texts);
            return texts.map(() => [0.1, 0.2]);
          }
        }
      },
      "../tools/tool-catalog": { getToolDefinitions: () => [], TOOL_DEFINITIONS: [] },
      "../policy/tool-policy": { getToolPolicy: () => "ask" },
      "../policy/policy-values": { toolPolicyOrAsk: () => "ask" },
      svelte: { mount: () => {}, unmount: () => {} },
      "./StoragePanel.svelte": { default: {} },
      "./providers-panel": { providersTab: () => {}, modelSelector: () => {} },
      "./server-panel": { serverPanel: () => {} },
      "./mcp-panel": { mcpClientPanel: () => {} },
      "./privacy-panel": { privacyPanel: () => {} },
      "./controls": { addPolicyOptions: () => {} },
      "./secrets": { secureStorageAvailable: () => true },
      "../vault/file-text": { configureOcr: () => {} }
    }));

    const plugin = {
      settings: {
        embeddingUrl: "https://api.example.com/v1",
        dlpEnabled: false,
        testEmbeddingDocument: "Contact alice@example.com for details.",
        testEmbeddingQuery: "alice@example.com"
      }
    };
    const settings = new SettingsClass({ vault: {} }, plugin);

    // Blocks when confirmSensitiveContent is unavailable.
    localSettings.length = 0;
    settings.testConnection(container(), "embeddings");
    await localSettings[0].button.click();
    assert.equal(embedCalls.length, 0);
    assert.match(localSettings[0].description, /blocked|approval/i);

    // Blocks when confirmSensitiveContent returns false.
    plugin.confirmSensitiveContent = async (rules, destination) => {
      prompts.push({ rules, destination });
      return false;
    };
    await localSettings[0].button.click();
    assert.equal(embedCalls.length, 0);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].destination, "https://api.example.com");
    assert.ok(prompts[0].rules.some(rule => rule.ruleId === "email-address"));

    // Proceeds when confirmSensitiveContent approves.
    plugin.confirmSensitiveContent = async () => true;
    await localSettings[0].button.click();
    assert.equal(embedCalls.length, 2);
    assert.match(localSettings[0].description, /succeeded/i);

    // Skips scanning on loopback endpoints.
    embedCalls.length = 0;
    prompts.length = 0;
    plugin.settings.embeddingUrl = "http://127.0.0.1:11434/v1";
    plugin.confirmSensitiveContent = async () => { prompts.push("unexpected"); return false; };
    await localSettings[0].button.click();
    assert.equal(prompts.length, 0);
    assert.equal(embedCalls.length, 2);
  } finally {
    if (savedSettingsModule) require.cache[settingsPath] = savedSettingsModule;
    else delete require.cache[settingsPath];
    if (savedPrivacyModule) require.cache[privacyPath] = savedPrivacyModule;
    else delete require.cache[privacyPath];
  }
});
