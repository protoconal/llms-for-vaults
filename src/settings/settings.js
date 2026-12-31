const { PluginSettingTab, Setting, Notice, openExternal } = require("obsidian");
const { ModelClient } = require("../models/client");
const { getToolDefinitions } = require("../tools/tool-catalog");
const { DEFAULTS, PANEL_TEXT_SIZES, parsePositiveNumber } = require("./settings-schema");
const { LARGE_FILE_FALLBACKS } = require("../vault/search");
const { getToolPolicy } = require("../policy/tool-policy");
const { toolPolicyOrAsk } = require("../policy/policy-values");
const { mount, unmount } = require("svelte");
const StoragePanel = require("./StoragePanel.svelte").default;
const { providersTab, modelSelector } = require("./providers-panel");
const { serverPanel } = require("./server-panel");
const { mcpClientPanel } = require("./mcp-panel");
const { privacyPanel } = require("./privacy-panel");
const { saveSetting } = require("./save-setting");
const { addPolicyOptions } = require("./controls");
const { chromaCandidates, matchingSecrets } = require("./secrets");
const { credentialControls } = require("./credential-controls");
const { encryptionPanel } = require("./encryption-panel");
const { isLoopbackHost } = require("../shared/loopback");
const { approveEmbedding } = require("../retrieval/embedding-privacy");
const { AUTO_RENAME_MODES } = require("../chat/session/chat-naming");
const { t } = require("../shared/i18n");

function safeHostname(url) {
  try { return new URL(url).hostname; }
  catch { return ""; }
}

function tabs() {
  return [
    ["panels", t("settings.tabs.panels")],
    ["chat", t("settings.tabs.chat")],
    ["embeddings", t("settings.tabs.embeddings")],
    ["providers", t("settings.tabs.providers")],
    ["storage", t("settings.tabs.storage")],
    ["encryption", t("settings.tabs.encryption")],
    ["indexing", t("settings.tabs.indexing")],
    ["ocr", t("settings.tabs.ocr")],
    ["mcp", t("settings.tabs.mcp")],
    ["policy", t("settings.tabs.policy")],
    ["privacy", t("settings.tabs.privacy")]
  ];
}

const ISSUE_URL = "https://github.com/protoconal/llms-for-vaults/issues/new?template=bug_report.yml";

class LLMSettings extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.tab = "panels";
    require("../vault/file-text").configureOcr(app.vault, plugin.settings);
  }
  display() {
    const { containerEl: el } = this;
    this.hide();
    el.empty();
    el.addClass("llms-settings");
    el.createEl("h2", { text: t("settings.tabs.pluginHeading") });
    const nav = el.createDiv({ cls: "llms-tabs", attr: { role: "tablist" } });
    const body = el.createDiv({ cls: "llms-tab-body" });
    for (const [id, label] of tabs()) {
      const button = nav.createEl("button", { text: label, cls: "llms-tab" + (id === this.tab ? " is-active" : ""), attr: { role: "tab" } });
      button.onclick = () => { this.tab = id; this.display(); };
    }
    this[this.tab + "Tab"](body);
  }
  panelsTab(el) {
    const { plugin } = this;
    new Setting(el).setName(t("settings.panels.heading")).setHeading()
      .setDesc(t("settings.panels.headingDesc"));
    const textSize = new Setting(el).setName(t("settings.panels.textSizeName"))
      .setDesc(t("settings.panels.textSizeDesc"));
    textSize.descEl.id = "llms-panel-text-size-help";
    textSize.addDropdown(dropdown => {
      dropdown.selectEl.setAttribute("aria-label", t("settings.panels.textSizeName"));
      dropdown.selectEl.setAttribute("aria-describedby", textSize.descEl.id);
      for (const size of PANEL_TEXT_SIZES) dropdown.addOption(String(size), `${size}%`);
      // Saving must not steal focus while keyboard users step through sizes.
      let save = Promise.resolve();
      dropdown.setValue(String(plugin.settings.panelTextSize)).onChange(value => {
        save = save.then(async () => {
          const size = Number(value);
          try {
            if (!PANEL_TEXT_SIZES.includes(size)) throw new Error(t("settings.panels.invalidTextSize"));
            await saveSetting(plugin, "panelTextSize", size);
            plugin.refreshPanelTextSize();
          } catch (error) {
            if (dropdown.getValue() === value) dropdown.setValue(String(plugin.settings.panelTextSize));
            new Notice(t("settings.panels.textSizeSaveFailed", { message: error.message }));
          }
        });
        return save;
      });
    });
    for (const [name, description, open] of [
      [t("settings.panels.chatName"), t("settings.panels.chatDesc"), () => this.plugin.openChat()],
      [t("settings.panels.jobsName"), t("settings.panels.jobsDesc"), () => this.plugin.openJobs()],
      [t("settings.panels.chatSessionsName"), t("settings.panels.chatSessionsDesc"), () => this.plugin.openChatSessions()]
    ]) {
      new Setting(el).setName(name).setDesc(description)
        .addButton(button => button.setButtonText(t("settings.panels.openButton")).onClick(open));
    }
    new Setting(el).setName(t("settings.panels.reportIssueName"))
      .setDesc(t("settings.panels.reportIssueDesc"))
      .addButton(button => button.setButtonText(t("settings.panels.reportIssueButton")).onClick(() => openExternal(ISSUE_URL)));
  }
  text(el, name, description, key, password = false) {
    const { plugin } = this;
    new Setting(el).setName(name).setDesc(description).addText(text => {
      text.setValue(plugin.settings[key]).onChange(async value => { plugin.settings[key] = value.trim(); await plugin.saveSettings(); });
      if (password) text.inputEl.type = "password";
    });
  }
  number(el, name, description, key, integer = false) {
    const { plugin } = this;
    new Setting(el).setName(name).setDesc(description).addText(text => text.setValue(String(plugin.settings[key])).onChange(async value => {
      plugin.settings[key] = parsePositiveNumber(value, integer);
      await plugin.saveSettings();
    }));
  }
  toggle(el, name, description, key) {
    const { plugin } = this;
    const stored = plugin.settings[key];
    new Setting(el).setName(name).setDesc(description)
      .addToggle(toggle => toggle.setValue(typeof stored === "boolean" ? stored : DEFAULTS[key]).onChange(async value => {
        plugin.settings[key] = value;
        await plugin.saveSettings();
      }));
  }
  testConnection(el, kind) {
    const label = kind === "chat" ? t("settings.test.chatLabel") : t("settings.test.embeddingLabel");
    const setting = new Setting(el).setName(kind === "chat" ? t("settings.test.testChatName") : t("settings.test.testEmbeddingName"))
      .setDesc(t("settings.test.testDesc"));
    setting.addButton(b => b.setButtonText(t("settings.test.testButton")).onClick(async () => {
      b.setDisabled(true).setButtonText(t("settings.test.testing"));
      setting.setDesc(t("settings.test.testing"));
      try {
        const configured = this.plugin.settings.testChatMaxTokens;
        const testMaxTokens = configured === 0 ? 0 : (parsePositiveNumber(configured, true) || DEFAULTS.testChatMaxTokens);
        const settings = { ...this.plugin.settings, chatMaxTokens: testMaxTokens };
        const models = new ModelClient(settings);
        let result;
        if (kind === "chat") {
          await models.chat([{ role: "user", content: "Reply with the word OK." }], {
            onSensitiveContent: rules => typeof this.plugin.confirmSensitiveContent === "function"
              ? this.plugin.confirmSensitiveContent(rules) : false
          });
          result = t("settings.test.chatSucceeded");
        } else {
          const sampleDoc = (this.plugin.settings.testEmbeddingDocument || "").trim() || DEFAULTS.testEmbeddingDocument;
          const sampleQuery = (this.plugin.settings.testEmbeddingQuery || "").trim() || DEFAULTS.testEmbeddingQuery;
          const approved = await approveEmbedding(settings, [sampleDoc, sampleQuery], "Embedding connection test",
            ({ destination, rules }) => typeof this.plugin.confirmSensitiveContent === "function"
              ? this.plugin.confirmSensitiveContent(rules, destination) : false);
          if (!approved) {
            throw new Error("Request blocked: sensitive content was found and explicit approval was not given.");
          }
          const [document] = await models.embed([sampleDoc]);
          const [query] = await models.embed([sampleQuery], "query");
          if (document.length !== query.length) throw new Error(t("settings.test.dimensionsDiffer"));
          result = t("settings.test.embeddingSucceeded", { dimensions: document.length });
        }
        setting.setDesc(result);
        new Notice(result);
      } catch (error) {
        const message = t("settings.test.testFailed", { label, message: error.message });
        setting.setDesc(message);
        new Notice(message, 10000);
      } finally {
        b.setDisabled(false).setButtonText(t("settings.test.testButton"));
      }
    }));
  }
  chatTab(el) {
    const { plugin } = this;
    new Setting(el).setName(t("settings.chat.connectionHeading")).setHeading();
    modelSelector(el, plugin, "chat");
    new Setting(el).setName(t("settings.chat.testingHeading")).setHeading();
    this.number(el, t("settings.chat.testMaxTokensName"), t("settings.chat.testMaxTokensDesc"), "testChatMaxTokens", true);
    this.testConnection(el, "chat");
    new Setting(el).setName(t("settings.chat.chatHeading")).setHeading();
    this.toggle(el, t("settings.chat.openNewChatName"), t("settings.chat.openNewChatDesc"), "openNewChat");
    new Setting(el).setName(t("settings.chat.autoRenameName")).setDesc(t("settings.chat.autoRenameDesc"))
      .addDropdown(d => d
        .addOption("off", t("settings.chat.autoRenameOff"))
        .addOption("first-message", t("settings.chat.autoRenameFirstMessage"))
        .addOption("model", t("settings.chat.autoRenameModel"))
        .setValue(AUTO_RENAME_MODES.includes(plugin.settings.autoRenameChats) ? plugin.settings.autoRenameChats : "off")
        .onChange(async value => { plugin.settings.autoRenameChats = value; await plugin.saveSettings(); }));
    this.number(el, t("settings.chat.maxReplyTokensName"), t("settings.chat.maxReplyTokensDesc"), "chatMaxTokens", true);
    this.number(el, t("settings.chat.requestTimeoutName"), t("settings.chat.requestTimeoutDesc"), "requestTimeoutSeconds", true);
    this.number(el, t("settings.chat.contextTokensName"), t("settings.chat.contextTokensDesc"), "chatContextTokens", true);
    this.toggle(el, t("settings.chat.silenceLimitWarningsName"),
      t("settings.chat.silenceLimitWarningsDesc"),
      "suppressRequestLimitWarnings");
    this.toggle(el, t("settings.chat.exportToolCallsName"),
      t("settings.chat.exportToolCallsDesc"), "includeToolCallsInExport");
    this.toggle(el, t("settings.chat.streamResponsesName"),
      t("settings.chat.streamResponsesDesc"),
      "streamChatResponses");
    this.toggle(el, t("settings.chat.scheduledIndexingName"),
      t("settings.chat.scheduledIndexingDesc"),
      "useRetrieval");
    new Setting(el).setName(t("settings.chat.toolsHeading")).setHeading();
    this.number(el, t("settings.chat.maxToolCallsName"), t("settings.chat.maxToolCallsDesc"), "maxToolCalls", true);
    this.toggle(el, t("settings.chat.bypassToolCallLimitName"),
      t("settings.chat.bypassToolCallLimitDesc"),
      "bypassToolCallLimit");
    new Setting(el).setName(t("settings.chat.textSearchHeading")).setHeading();
    this.number(el, t("settings.chat.textSearchMaxFileName"),
      t("settings.chat.textSearchMaxFileDesc"),
      "textSearchMaxFileMB");
    this.largeFileFallbacks(el);
  }
  largeFileFallbacks(el) {
    const { plugin } = this;
    const labels = {
      embeddings: [t("settings.chat.fallbackEmbeddingsName"), t("settings.chat.fallbackEmbeddingsDesc")],
      javascript: [t("settings.chat.fallbackJavascriptName"), t("settings.chat.fallbackJavascriptDesc")]
    };
    new Setting(el).setName(t("settings.chat.largeFileFallbacksName"))
      .setDesc(t("settings.chat.largeFileFallbacksDesc"));
    const enabled = plugin.settings.textSearchLargeFileFallbacks;
    const save = async list => { plugin.settings.textSearchLargeFileFallbacks = list; await plugin.saveSettings(); this.display(); };
    const order = [...enabled, ...LARGE_FILE_FALLBACKS.filter(id => !enabled.includes(id))];
    order.forEach(id => {
      const index = enabled.indexOf(id);
      const setting = new Setting(el).setName(index >= 0 ? t("settings.chat.fallbackOrderedName", { position: index + 1, label: labels[id][0] }) : labels[id][0]).setDesc(labels[id][1]);
      if (index >= 0) {
        setting.addExtraButton(b => b.setIcon("arrow-up").setTooltip(t("settings.chat.fallbackTryEarlier")).setDisabled(index === 0).onClick(() => {
          if (index === 0) return;
          const list = [...enabled];
          [list[index - 1], list[index]] = [list[index], list[index - 1]];
          return save(list);
        }));
        setting.addExtraButton(b => b.setIcon("arrow-down").setTooltip(t("settings.chat.fallbackTryLater")).setDisabled(index === enabled.length - 1).onClick(() => {
          if (index === enabled.length - 1) return;
          const list = [...enabled];
          [list[index], list[index + 1]] = [list[index + 1], list[index]];
          return save(list);
        }));
      }
      setting.addToggle(toggle => toggle.setValue(index >= 0).onChange(value =>
        save(value ? [...enabled, id] : enabled.filter(entry => entry !== id))));
    });
  }
  embeddingsTab(el) {
    const { plugin } = this;
    new Setting(el).setName(t("settings.embeddings.connectionHeading")).setHeading();
    modelSelector(el, plugin, "embedding");
    new Setting(el).setName(t("settings.embeddings.testingHeading")).setHeading();
    this.text(el, t("settings.embeddings.testDocumentName"), t("settings.embeddings.testDocumentDesc"), "testEmbeddingDocument");
    this.text(el, t("settings.embeddings.testQueryName"), t("settings.embeddings.testQueryDesc"), "testEmbeddingQuery");
    this.testConnection(el, "embeddings");
    new Setting(el).setName(t("settings.embeddings.relevanceHeading")).setHeading();
    this.toggle(el, t("settings.embeddings.cutoffEnabledName"), t("settings.embeddings.cutoffEnabledDesc"), "retrievalCutoffEnabled");
    new Setting(el).setName(t("settings.embeddings.minScoreName")).setDesc(t("settings.embeddings.minScoreDesc"))
      .addText(text => text.setValue(String(plugin.settings.retrievalMinScore ?? 0.3)).onChange(async value => {
        const parsed = Number(value);
        plugin.settings.retrievalMinScore = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
        await plugin.saveSettings();
      }));
    new Setting(el).setName(t("settings.embeddings.priorityBoostName")).setDesc(t("settings.embeddings.priorityBoostDesc"))
      .addText(text => text.setValue(String(plugin.settings.retrievalPriorityBoost ?? 0.15)).onChange(async value => {
        const parsed = Number(value);
        plugin.settings.retrievalPriorityBoost = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
        await plugin.saveSettings();
      }));
  }
  providersTab(el) { providersTab(el, this.plugin, () => this.display()); }
  encryptionTab(el) { encryptionPanel(el, this.plugin, () => this.display()); }
  storageTab(el) {
    const { plugin } = this;
    new Setting(el).setName(t("settings.storage.vectorStoreHeading")).setHeading();
    new Setting(el).setName(t("settings.storage.backendName")).setDesc(t("settings.storage.backendDesc"))
      .addDropdown(d => d.addOption("local", t("settings.storage.backendLocal")).addOption("chroma", t("settings.storage.backendChroma")).addOption("sqlite", t("settings.storage.backendSqlite"))
        .setValue(plugin.settings.vectorStore).onChange(async value => { plugin.settings.vectorStore = value; await plugin.saveSettings(); plugin.startSqliteServer(); this.display(); }));
    this.text(el, t("settings.storage.collectionName"), t("settings.storage.collectionDesc"), "collection");
    if (plugin.settings.vectorStore === "chroma") {
      this.text(el, t("settings.storage.chromaUrlName"), t("settings.storage.chromaUrlDesc"), "chromaUrl");
      new Setting(el).setName(t("settings.storage.chromaTokenName")).setDesc(t("settings.storage.chromaTokenDesc"));
      const settings = plugin.settings;
      credentialControls(el, plugin.app, {
        get secretName() { return settings.chromaSecretName; }, set secretName(value) { settings.chromaSecretName = value; },
        get vaultValue() { return settings.chromaVaultToken; }, set vaultValue(value) { settings.chromaVaultToken = value; },
        get order() { return settings.chromaCredentialOrder; }, set order(value) { settings.chromaCredentialOrder = value; },
        candidates: () => chromaCandidates(plugin.app, settings),
        matches: () => matchingSecrets(plugin.app, { name: "chroma", url: settings.chromaUrl }),
        vaultState: () => plugin.vaultEncryption?.status || "off",
        changed: async () => {
          plugin.refreshCredentials?.();
          try { await plugin.saveSettings(); }
          catch (error) { new Notice(t("settings.credentials.notSaved", { error: error.message }), 10000); }
        }
      });
      if (/^http:/i.test(plugin.settings.chromaUrl) && !isLoopbackHost(safeHostname(plugin.settings.chromaUrl))) {
        el.createDiv({ cls: "llms-notice", text: t("settings.storage.chromaInsecureNotice") });
      }
      this.text(el, t("settings.storage.chromaTenantName"), t("settings.storage.chromaTenantDesc"), "chromaTenant");
      this.text(el, t("settings.storage.chromaDatabaseName"), t("settings.storage.chromaDatabaseDesc"), "chromaDatabase");
    } else if (plugin.settings.vectorStore === "sqlite") {
      el.createDiv({ cls: "llms-notice", text: t("settings.storage.sqliteNotice") });
      this.toggle(el, t("settings.storage.binaryPrefilterName"),
        t("settings.storage.binaryPrefilterDesc"),
        "sqliteBinarySearch");
    }
    if (plugin.settings.vectorStore === "sqlite" || plugin.sqliteServers().length) this.sqliteServerSetting(el);
    this.panel = el.createDiv();
    this.component = mount(StoragePanel, { target: this.panel, props: { load: () => plugin.storageStats(), reset: () => plugin.resetCollection() } });
  }
  sqliteServerSetting(el) {
    const { plugin } = this;
    const setting = new Setting(el).setName(t("settings.storage.sqliteServerName"));
    const describe = () => {
      const servers = plugin.sqliteServers();
      setting.setDesc(servers.length
        ? servers.map(s => t("settings.storage.sqliteServerRunning", { pid: s.pid, requests: s.requests, time: new Date(s.startedAt).toLocaleTimeString(), path: s.databasePath })).join("\n") + "\n" + t("settings.storage.sqliteServerRestartNote")
        : t("settings.storage.sqliteServerStopped"));
    };
    describe();
    setting.addButton(b => b.setButtonText(t("settings.storage.sqliteServerRefresh")).onClick(describe));
    setting.addButton(b => b.setButtonText(t("settings.storage.sqliteServerKill")).setWarning().onClick(() => { plugin.stopSqliteServers(); describe(); }));
  }
  indexingTab(el) {
    new Setting(el).setName(t("settings.indexing.scheduleHeading")).setHeading();
    this.number(el, t("settings.indexing.autoIndexName"), t("settings.indexing.autoIndexDesc"), "autoIndexHours");
    this.number(el, t("settings.indexing.fullReindexIntervalName"), t("settings.indexing.fullReindexIntervalDesc"), "fullReindexDays");
    new Setting(el).setName(t("settings.indexing.actionsHeading")).setHeading();
    new Setting(el).setName(t("settings.indexing.indexNowName")).setDesc(t("settings.indexing.indexNowDesc"))
      .addButton(b => b.setButtonText(t("settings.indexing.indexNowButton")).setCta().onClick(() => this.plugin.runIndex()));
    new Setting(el).setName(t("settings.indexing.fullReindexName")).setDesc(t("settings.indexing.fullReindexDesc"))
      .addButton(b => b.setButtonText(t("settings.indexing.fullReindexButton")).onClick(() => this.plugin.runIndex({ full: true })));
  }
  ocrTab(el) {
    this.toggle(el, t("settings.ocr.includeBinaryName"),
      t("settings.ocr.includeBinaryDesc"),
      "includeBinaryFiles");
    const { ocrCommand, testOcrTools } = require("../vault/file-text");
    for (const [tool, key] of [["tesseract", "tesseractPath"], ["pdftotext", "pdftotextPath"], ["pdftoppm", "pdftoppmPath"]]) {
      const description = t("settings.ocr.executableDesc");
      const setting = new Setting(el).setName(t("settings.ocr.executableName", { tool })).setDesc(description);
      setting.addText(text => text.setPlaceholder(t("settings.ocr.executablePlaceholder", { tool })).setValue(this.plugin.settings[key] ?? "")
        .onChange(async value => {
          this.plugin.settings[key] = value.trim();
          try {
            ocrCommand(this.plugin.settings, tool);
            setting.setDesc(description);
          } catch (error) { setting.setDesc(error.message); }
          try { await this.plugin.saveSettings(); }
          catch (error) { setting.setDesc(t("settings.ocr.executableSaveFailed", { tool, message: error.message })); }
        }));
    }
    const test = new Setting(el).setName(t("settings.ocr.testName"))
      .setDesc(t("settings.ocr.testDesc"));
    test.addButton(button => button.setButtonText(t("settings.ocr.testButton")).onClick(async () => {
      button.setDisabled(true);
      try {
        await testOcrTools(this.plugin.settings);
        test.setDesc(t("settings.ocr.testSucceeded"));
      } catch (error) {
        test.setDesc(t("settings.ocr.testFailed", { message: error.message }));
        new Notice(t("settings.ocr.testFailed", { message: error.message }), 10000);
      } finally { button.setDisabled(false); }
    }));
    el.createDiv({ cls: "llms-notice", text: t("settings.ocr.limitationsNotice") });
  }
  mcpTab(el) {
    serverPanel(el, this.plugin, () => this.display());
    this.mcpUnsubscribe = mcpClientPanel(el, this.plugin, { app: this.app, redraw: () => this.display() });
  }
  policyTab(el) {
    const { plugin } = this;
    new Setting(el).setName(t("settings.policy.toolPoliciesHeading")).setHeading();
    const fallback = new Setting(el).setName(t("settings.policy.defaultPolicyName"))
      .setDesc(t("settings.policy.defaultPolicyDesc"))
      .addDropdown(d => addPolicyOptions(d)
        .setValue(toolPolicyOrAsk(plugin.settings.defaultToolPolicy))
        .onChange(async value => {
          plugin.settings.defaultToolPolicy = value;
          await plugin.saveSettings();
        }));
    fallback.settingEl.addClass("llms-policy-default");
    this.toggle(el, t("settings.policy.piiScanName"),
      t("settings.policy.piiScanDesc"),
      "piiScanEnabled");
    for (const tool of getToolDefinitions()) {
      const name = tool.function.name;
      new Setting(el).setName(name).setDesc(tool.function.description)
        .addDropdown(d => addPolicyOptions(d)
          .setValue(getToolPolicy(plugin.settings, name)).onChange(async value => {
            plugin.settings.toolPolicies = { ...(plugin.settings.toolPolicies || {}), [name]: value };
            await plugin.saveSettings();
          }));
    }
    new Setting(el).setName(t("settings.policy.subpluginToolsHeading")).setHeading()
      .setDesc(t("settings.policy.subpluginToolsDesc"));
    const subpluginEntries = plugin.subpluginToolEntries?.() || [];
    if (!subpluginEntries.length) el.createDiv({ cls: "llms-notice", text: t("settings.policy.noSubpluginTools") });
    for (const tool of subpluginEntries) {
      const name = tool.definition.function.name;
      const configured = plugin.settings.subpluginTools?.[name] || {};
      const setting = new Setting(el).setName(`${tool.subplugin.providerName}: ${tool.subplugin.toolName}`)
        .setDesc(tool.definition.function.description);
      const saveToolSetting = async changes => {
        const previous = plugin.settings.subpluginTools;
        const current = previous?.[name] || { enabled: false, policy: "ask" };
        const next = {
          ...(previous || {}),
          [name]: { ...current, ...changes }
        };
        try { await saveSetting(plugin, "subpluginTools", next); return true; }
        catch (error) {
          new Notice(t("settings.policy.subpluginSaveFailed", { message: error.message }));
          return false;
        }
      };
      let policyDropdown;
      setting.addToggle(toggle => toggle.setValue(configured.enabled === true)
        .onChange(async enabled => {
          const saved = await saveToolSetting({ enabled });
          if (!saved) toggle.setValue(!enabled);
          policyDropdown.setDisabled(plugin.settings.subpluginTools?.[name]?.enabled !== true);
        }));
      setting.addDropdown(dropdown => {
        policyDropdown = addPolicyOptions(dropdown)
          .setValue(toolPolicyOrAsk(configured.policy))
          .setDisabled(configured.enabled !== true)
          .onChange(async policy => {
          if (!await saveToolSetting({ policy })) {
            dropdown.setValue(toolPolicyOrAsk(configured.policy));
          }
          });
      });
    }
  }
  privacyTab(el) { privacyPanel(el, this.plugin, { app: this.app, redraw: () => this.display() }); }
  hide() {
    // Keychain secrets may have been edited in Obsidian's own settings meanwhile.
    this.plugin.refreshCredentials?.();
    if (this.component) { unmount(this.component); this.component = null; }
    if (this.mcpUnsubscribe) { this.mcpUnsubscribe(); this.mcpUnsubscribe = null; }
  }
}

module.exports = { LLMSettings, DEFAULTS };
