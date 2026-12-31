const { Plugin, Notice, Platform } = require("obsidian");
const { ChatView, ChatSessionsView, SkillsView, CHAT_VIEW_TYPE, CHAT_SESSIONS_VIEW_TYPE, SKILLS_VIEW_TYPE } = require("./chat/ui/chat-views");
const { loadSkills, SkillPicker } = require("./vault/skills");
const { ModelClient } = require("./models/client");
const { CatalogCache } = require("./models/limits");
const { INDEX_TICK_MS } = require("./shared/constants");
const { upgradeDefaultPiiRules } = require("./policy/pii-rules");
const { sqliteManager } = require("./retrieval/sqliteserver");
const { releaseLocalStores } = require("./retrieval/localstore");
const { LLMSettings, DEFAULTS } = require("./settings/settings");
const { PANEL_TEXT_SIZES, sanitizeHostList } = require("./settings/settings-schema");
const { diagnostic, failureDetails } = require("./shared/diagnostics");
const { JOBS_VIEW_TYPE, IndexJobs, JobsView } = require("./retrieval/jobs");
const { McpConnections } = require("./mcp/connections");
const { migrateModelProviders, applyModelSelection } = require("./settings/model-providers");
const { migrateCredentials, persistableSettings, refreshCredentials } = require("./settings/secrets");
const { VaultEncryption } = require("./settings/vault-crypto");
const { openUnlockModal } = require("./settings/encryption-panel");
const { SubpluginToolRegistry } = require("./tools/subplugin-registry");
const { LocalMcpController } = require("./mcp/server-controller");
const { AUTO_RENAME_MODES } = require("./chat/session/chat-naming");
const { pluginDataPath } = require("./shared/plugin-paths");
const { uniquePath } = require("./vault/unique-path");
const { sanitizeLargeFileFallbacks } = require("./vault/search");
const { t } = require("./shared/i18n");
const indexing = require("./retrieval/indexing-service");
const { answerTurn, confirmSensitiveContent, generateWikiPage } = require("./chat/loop/turn-service");

module.exports = class LLMPlugin extends Plugin {
  async onload() {
    this.unloading = false;
    this.shutdown = new AbortController();
    const persisted = await this.loadData() || {};
    // Keys are deliberately not defaults: they come from secret storage or, for the environment, per endpoint
    // at runtime (see environmentKey), and are never written back to data.json.
    const envDefaults = {
      chatProvider: process.env.LLM_CHAT_PROVIDER || undefined,
      chatUrl: process.env.LLM_CHAT_URL || undefined,
      chatModel: process.env.LLM_CHAT_MODEL || undefined,
      embeddingProvider: process.env.LLM_EMBEDDING_PROVIDER || undefined,
      embeddingUrl: process.env.LLM_EMBEDDING_URL || undefined,
      embeddingModel: process.env.LLM_EMBEDDING_MODEL || undefined
    };
    Object.keys(envDefaults).forEach(key => {
      if (envDefaults[key] === undefined) delete envDefaults[key];
    });
    this.settings = Object.assign(JSON.parse(JSON.stringify(DEFAULTS)), envDefaults, persisted);
    if (!PANEL_TEXT_SIZES.includes(this.settings.panelTextSize)) this.settings.panelTextSize = DEFAULTS.panelTextSize;
    if (!AUTO_RENAME_MODES.includes(this.settings.autoRenameChats)) this.settings.autoRenameChats = DEFAULTS.autoRenameChats;
    this.settings.piiRules = upgradeDefaultPiiRules(this.settings.piiRules);
    this.settings.remoteMediaAllowedHosts = sanitizeHostList(this.settings.remoteMediaAllowedHosts);
    this.settings.textSearchLargeFileFallbacks = sanitizeLargeFileFallbacks(this.settings.textSearchLargeFileFallbacks);
    migrateModelProviders(this.settings);
    const hasLegacyKeys = migrateCredentials(this.settings, this.app);
    // Encrypted vault keys start locked: they read as empty, so other credential sources apply until unlocked.
    this.vaultEncryption = new VaultEncryption(this.app, () => this.settings, { desktop: Boolean(Platform?.isDesktopApp) });
    this.vaultEncryption.lock();
    for (const kind of ["chat", "embedding"]) {
      try { applyModelSelection(this.settings, kind, this.app); }
      catch (error) {
        diagnostic(`Could not apply saved ${kind} model selection`, failureDetails(error), true);
        new Notice(`Saved ${kind} model selection could not be applied: ${error.message}`, 10000);
      }
    }
    refreshCredentials(this.settings, this.app);
    if (hasLegacyKeys) {
      try { await this.saveSettings(); }
      catch (error) { new Notice(`API keys could not be moved to secret storage: ${error.message}`, 10000); }
    }
    this.catalog = new CatalogCache();
    this.mcpConnections = new McpConnections();
    this.localMcpServer = Platform?.isDesktopApp ? new LocalMcpController(this) : null;
    this.subpluginToolRegistry = new SubpluginToolRegistry();
    this.indexJobs = new IndexJobs();
    const workspace = this.app.workspace;
    if (workspace?.on) this.registerEvent(workspace.on("file-menu", (menu, file) => this.addIndexFileActions(menu, file)));
    this.registerView(JOBS_VIEW_TYPE, leaf => {
      const view = new JobsView(leaf, this.indexJobs);
      view.setTextSize(this.settings.panelTextSize);
      return view;
    });
    this.registerView(CHAT_VIEW_TYPE, leaf => new ChatView(leaf, this, () => { this.refreshCredentials(); return new ModelClient({ ...this.settings }, this.catalog); }));
    this.registerView(CHAT_SESSIONS_VIEW_TYPE, leaf => new ChatSessionsView(leaf, this, () => { this.refreshCredentials(); return new ModelClient({ ...this.settings }, this.catalog); }));
    this.registerView(SKILLS_VIEW_TYPE, leaf => new SkillsView(leaf, this, () => { this.refreshCredentials(); return new ModelClient({ ...this.settings }, this.catalog); }));
    this.addSettingTab(new LLMSettings(this.app, this));
    this.addRibbonIcon("messages-square", "Open LLM chat", () => this.openChat());
    this.addCommand({ id: "open-chat", name: "Open LLM chat", callback: () => this.openChat() });
    this.addCommand({ id: "open-chat-sessions", name: "Open LLM chat sessions", callback: () => this.openChatSessions() });
    this.addCommand({ id: "open-skills", name: "Open LLM skills", callback: () => this.openSkills() });
    this.addCommand({ id: "open-index-jobs", name: "Open LLM indexing jobs", callback: () => this.openJobs() });
    this.addCommand({ id: "index-vault", name: "Index vault for retrieval", callback: () => this.runIndex() });
    this.addCommand({ id: "full-reindex-vault", name: "Full re-index of vault", callback: () => this.runIndex({ full: true }) });
    this.addCommand({ id: "run-skill", name: "Run skill", callback: () => this.pickSkill() });
    this.addCommand({ id: "generate-wiki", name: "Generate wiki page from active note", callback: () => this.generateWiki() });
    this.addCommand({ id: "unlock-vault-keys", name: t("settings.encryption.unlockCommand"), checkCallback: checking => {
      if (!this.vaultEncryption.locked) return false;
      if (!checking) this.unlockVaultKeys();
      return true;
    } });
    this.addCommand({ id: "lock-vault-keys", name: t("settings.encryption.lockCommand"), checkCallback: checking => {
      if (this.vaultEncryption.status !== "unlocked") return false;
      if (!checking) this.lockVaultKeys();
      return true;
    } });
    if (this.vaultEncryption.enabled && this.app.workspace?.onLayoutReady) {
      this.app.workspace.onLayoutReady(() => this.unlockVaultKeys({ startup: true }));
    }
    if (this.app.workspace && this.app.workspace.onLayoutReady) this.app.workspace.onLayoutReady(() => this.startSqliteServer());
    this.registerInterval(setInterval(() => this.tick(), INDEX_TICK_MS));
    if (this.app.workspace && this.app.workspace.onLayoutReady) {
      this.app.workspace.onLayoutReady(() => {
        const timer = setTimeout(() => this.tick(), 30000);
        if (typeof this.register === "function") this.register(() => clearTimeout(timer));
        else this.registerInterval(timer);
      });
    }
  }
  // Spawns the SQLite background server when that backend is selected; failures are reported, not thrown.
  startSqliteServer() {
    if (this.settings.vectorStore !== "sqlite") return;
    try { this.knowledge().store.start(); }
    catch (error) {
      diagnostic("SQLite server failed to start; see notice for details", failureDetails(error), true);
      new Notice(`SQLite server not started: ${error.message}`);
    }
  }
  onunload() {
    this.unloading = true;
    this.knowledgeCache = null;
    this.shutdown?.abort();
    for (const session of this.chatManager?.sessions?.values() ?? []) session.stop();
    this.vaultEncryption?.lock();
    if (this.settings) {
      this.settings.chatKey = "";
      this.settings.embeddingKey = "";
      this.settings.chromaToken = "";
    }
    releaseLocalStores();
    if (this.subpluginToolRegistry) this.subpluginToolRegistry.close();
    sqliteManager.stopAll();
    if (this.indexJobs) this.indexJobs.cancelApprovals();
    if (this.localMcpServer) this.localMcpServer.close().catch(error => {
      console.error("[LLMs for Vaults] Local MCP shutdown failed:", error.message);
      new Notice("The local MCP server could not be shut down cleanly.");
    });
    if (this.mcpConnections) this.mcpConnections.close().catch(error => {
      console.error("[LLMs for Vaults] MCP shutdown failed:", error.message);
      new Notice("MCP connections could not be closed.");
    });
  }
  registerToolProvider(provider) {
    if (!this.subpluginToolRegistry || this.unloading) {
      throw new Error("The Obsidian tool registration API is unavailable while the plugin is unloading.");
    }
    return this.subpluginToolRegistry.register(provider, () => this.settings, () => this.unloading);
  }
  subpluginToolEntries() {
    return this.subpluginToolRegistry ? this.subpluginToolRegistry.list() : [];
  }
  sqliteServers() { return sqliteManager.list(); }
  stopSqliteServers() { return sqliteManager.stopAll(); }
  indexStatePath() { return indexing.indexStatePath(this); }
  loadIndexState() { return indexing.loadIndexState(this); }
  saveIndexState() { return indexing.saveIndexState(this); }
  indexConfig() { return indexing.indexConfig(this); }
  tick() { return indexing.tickIndex(this); }
  resetCollection() { return indexing.resetCollection(this); }
  async saveSettings() {
    await this.vaultEncryption?.sealAll();
    await this.saveData(persistableSettings(this.settings));
  }
  // Unlocks encrypted vault keys with the remembered key or the password file, else asks for the password.
  async unlockVaultKeys({ startup = false } = {}) {
    const encryption = this.vaultEncryption;
    if (!encryption.locked) return true;
    if (await encryption.autoUnlock()) {
      await this.vaultKeysUnlocked();
      return true;
    }
    openUnlockModal(this, { startup });
    return false;
  }
  // Re-reads credentials and saves, which seals any vault key still saved as plaintext.
  async vaultKeysUnlocked() {
    this.refreshCredentials();
    const unreadable = this.vaultEncryption.unreadable.size;
    if (unreadable) new Notice(t("settings.encryption.unreadable", { count: unreadable }), 10000);
    try { await this.saveSettings(); }
    catch (error) { new Notice(t("settings.credentials.notSaved", { error: error.message }), 10000); }
  }
  lockVaultKeys() {
    this.vaultEncryption.lock();
    this.refreshCredentials();
    new Notice(t("settings.encryption.lockedNotice"));
  }
  // Re-reads credentials, so a Keychain secret edited in Obsidian's settings is used without a restart.
  refreshCredentials() { refreshCredentials(this.settings, this.app); }
  refreshPanelTextSize() {
    for (const session of this.chatManager?.sessions.values() ?? []) session.emit();
    for (const type of [JOBS_VIEW_TYPE, CHAT_VIEW_TYPE, CHAT_SESSIONS_VIEW_TYPE, SKILLS_VIEW_TYPE]) {
      for (const leaf of this.app.workspace.getLeavesOfType(type)) {
        leaf.view?.setTextSize?.(this.settings.panelTextSize);
      }
    }
  }
  knowledge() { return indexing.knowledge(this); }
  createKnowledge() { return indexing.createKnowledge(this); }
  indexedChunks(file) { return indexing.indexedChunks(this, file); }
  textSearchOptions() { return indexing.textSearchOptions(this); }
  async storageStats() {
    return this.knowledge().store.stats();
  }
  skillsDir() { return pluginDataPath(this.app.vault, this.manifest?.id, "skills"); }
  async skills() { return loadSkills(this.app.vault, this.skillsDir()); }
  async refreshSkills() {
    if (!this.chatManager) return;
    const loaded = await this.skills();
    for (const session of this.chatManager.sessions.values()) {
      session.skills = loaded;
      if (session.skillId && !loaded.some(skill => skill.id === session.skillId)) session.skillId = "";
      session.emit();
    }
  }
  async pickSkill() {
    try {
      new SkillPicker(this.app, await this.skills(), skill => this.runSkill(skill)).open();
    } catch (error) { new Notice(`Could not load skills: ${error.message}`); }
  }
  async createAndOpenNote(base, content) {
    const path = uniquePath(this.app.vault, base, "md", " ");
    const created = await this.app.vault.create(path, content);
    await this.app.workspace.getLeaf(false).openFile(created);
    new Notice(`Created ${path}`);
  }
  async runSkill(skill) {
    try {
      const file = this.app.workspace.getActiveFile();
      if (skill.context === "active" && file && file.extension !== "md") throw new Error("Open a Markdown note first.");
      new Notice(`Running ${skill.name}...`);
      const content = await this.answer(`Apply the "${skill.name}" skill.`,
        { contextMode: skill.context, skill, notePiiActions: this.notePrivacyActions() });
      const base = (file ? file.path.replace(/\.md$/i, "") : skill.name) + ` - ${skill.name}`;
      await this.createAndOpenNote(base, content);
    } catch (error) { new Notice(`Skill failed: ${error.message}`); }
  }
  async activateView(type, label) {
    let leaf = this.app.workspace.getLeavesOfType(type)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      if (!leaf) { new Notice(`Could not open the ${label} panel.`); return; }
      await leaf.setViewState({ type, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }
  openChat() { return this.activateView(CHAT_VIEW_TYPE, "chat"); }
  openChatSessions() { return this.activateView(CHAT_SESSIONS_VIEW_TYPE, "chat sessions"); }
  openSkills() { return this.activateView(SKILLS_VIEW_TYPE, "skills"); }
  openJobs() { return this.activateView(JOBS_VIEW_TYPE, "indexing jobs"); }
  async requestEmbeddingApproval(details) {
    if (!this.indexJobs || this.unloading) return false;
    await this.openJobs();
    if (this.unloading) return false;
    if (!this.indexJobs.views) {
      new Notice("Embedding approval unavailable; the content was not sent.");
      return false;
    }
    return this.indexJobs.requestApproval(details);
  }
  addIndexFileActions(menu, file) { return indexing.addIndexFileActions(this, menu, file); }
  forceFileIndex(path) { return indexing.forceFileIndex(this, path); }
  resolveSupportedFile(path) { return indexing.resolveSupportedFile(this, path); }
  fileIndexStatus(file) { return indexing.fileIndexStatus(this, file); }
  inspectFileEmbedding(path) { return indexing.inspectFileEmbedding(this, path); }
  prioritizeFileEmbedding(path) { return indexing.prioritizeFileEmbedding(this, path); }
  drainForcedIndex() { return indexing.drainForcedIndex(this); }
  indexChatAttachment(path) { return indexing.indexChatAttachment(this, path); }
  runIndex(options) { return indexing.runIndex(this, options); }
  answer(question, request, hooks) { return answerTurn(this, question, request, hooks); }
  confirmSensitiveContent(rules, destination) { return confirmSensitiveContent(this.app, rules, destination); }
  // Commands outside a chat (skills, wiki) apply the current chat's per-note Block and Redact defaults. Allow
  // decisions stay with their chat, so these commands can only be stricter than it, never looser.
  notePrivacyActions() {
    return this.chatManager?.current?.notePiiActions || new Map();
  }
  generateWiki() { return generateWikiPage(this); }
};
