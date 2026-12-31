const { Notice, Platform } = require("obsidian");
const { KnowledgeBase } = require("./knowledge");
const { ChromaStore } = require("./chromastore");
const { SQLiteStore } = require("./sqlitestore");
const { LocalStore, releaseLocalStores } = require("./localstore");
const { ModelClient } = require("../models/client");
const { diagnostic, failureDetails } = require("../shared/diagnostics");
const { pluginDataPath } = require("../shared/plugin-paths");
const { sanitizeLargeFileFallbacks } = require("../vault/search");
const { isSupportedFile } = require("../vault/file-text");
const { t } = require("../shared/i18n");

const CHUNK_VERSION = 2;

function indexStatePath(plugin) {
  return pluginDataPath(plugin.app.vault, plugin.manifest?.id, "index-state.json");
}

async function loadIndexState(plugin) {
  if (plugin.indexState) return plugin.indexState;
  let state = { config: "", lastFull: 0, lastRun: 0, files: {} };
  try {
    const data = JSON.parse(await plugin.app.vault.adapter.read(plugin.indexStatePath()));
    if (data && typeof data.config === "string" && data.files && typeof data.files === "object") state = { ...state, ...data };
  } catch (_) { /* missing or unreadable state means a full index */ }
  return plugin.indexState = state;
}

async function saveIndexState(plugin) {
  await plugin.app.vault.adapter.write(plugin.indexStatePath(), JSON.stringify(plugin.indexState));
}

function indexConfig(plugin) {
  const s = plugin.settings;
  return JSON.stringify([CHUNK_VERSION, s.vectorStore, s.collection, s.embeddingProvider, s.embeddingUrl, s.embeddingModel, s.chromaUrl, s.chromaTenant, s.chromaDatabase,
    ...(s.includeBinaryFiles === true ? ["binary-files"] : [])]);
}

// Cheap check against persisted timestamps; auto-indexing only starts after a manual index has succeeded once.
async function tickIndex(plugin) {
  const s = plugin.settings;
  if (plugin.indexing || !s.useRetrieval) return;
  const state = await plugin.loadIndexState();
  if (!state.lastRun) return;
  const now = Date.now();
  if (s.fullReindexDays > 0 && now - state.lastFull >= s.fullReindexDays * 864e5) await plugin.runIndex({ auto: true, full: true });
  else if (s.autoIndexHours > 0 && now - state.lastRun >= s.autoIndexHours * 36e5) await plugin.runIndex({ auto: true });
}

async function resetCollection(plugin) {
  const store = plugin.knowledge().store;
  if (typeof store.reset !== "function") throw new Error("This store cannot be reset from the plugin.");
  await store.reset();
  const state = await plugin.loadIndexState();
  state.files = {}; state.lastFull = 0;
  await plugin.saveIndexState();
}

function knowledgeKey(plugin) {
  const s = plugin.settings;
  return JSON.stringify([
    s.vectorStore,
    s.collection,
    s.embeddingProvider,
    s.embeddingUrl,
    s.embeddingModel,
    s.embeddingKey,
    s.vectorStore === "chroma" ? [s.chromaUrl, s.chromaTenant, s.chromaDatabase, s.chromaToken] : null,
    s.vectorStore === "sqlite" ? s.sqliteBinarySearch !== false : null,
    s.includeBinaryFiles === true,
    s.retrievalCutoffEnabled === true,
    s.retrievalMinScore,
    s.retrievalPriorityBoost,
    s.requestTimeoutSeconds,
    s.dlpEnabled === true ? [s.dlpAllowRemoteDev === true, s.dlpUrl, s.dlpModel] : false,
    s.piiRules,
    plugin.manifest?.id,
    plugin.manifest?.version,
    plugin.app?.vault?.configDir
  ]);
}

// One knowledge base per effective configuration: rebuilding it for every search repeated store setup (ChromaDB's
// collection lookup, SQLite binary resolution) and reset per-client state. Key only on fields createKnowledge uses.
function knowledge(plugin) {
  plugin.refreshCredentials();
  const key = knowledgeKey(plugin);
  const adapter = plugin.app?.vault?.adapter;
  if (plugin.knowledgeCache?.key === key && plugin.knowledgeCache.adapter === adapter) return plugin.knowledgeCache.kb;
  const kb = plugin.createKnowledge();
  plugin.knowledgeCache = { key, adapter, kb };
  return kb;
}

function createKnowledge(plugin) {
  const settings = { ...plugin.settings };
  let store;
  if (settings.vectorStore !== "local") releaseLocalStores();
  if (settings.vectorStore === "sqlite") {
    if (!Platform || !Platform.isDesktopApp || typeof plugin.app.vault.adapter.getBasePath !== "function") {
      throw new Error("SQLite storage requires a desktop vault and SQLite CLI. Use ChromaDB on mobile.");
    }
    const path = require("node:path");
    const databasePath = path.join(plugin.app.vault.adapter.getBasePath(), plugin.app.vault.configDir, "plugins", plugin.manifest.id, "vectors.sqlite3");
    store = new SQLiteStore(settings, databasePath, { version: plugin.manifest?.version });
  } else if (settings.vectorStore === "local") {
    store = new LocalStore(settings, plugin.app.vault.adapter, pluginDataPath(plugin.app.vault, plugin.manifest?.id, "vectors.json"));
  } else if (settings.vectorStore === "chroma") store = new ChromaStore(settings);
  else throw new Error("Unknown vector store.");
  return new KnowledgeBase(plugin.app.vault, new ModelClient(settings, plugin.catalog), store, plugin.indexJobs,
    { includeBinaryFiles: settings.includeBinaryFiles === true, embeddingPrivacy: settings,
      minScore: settings.retrievalCutoffEnabled === true ? settings.retrievalMinScore : 0,
      priorityBoost: settings.retrievalPriorityBoost,
      requestApproval: details => plugin.requestEmbeddingApproval(details) });
}

// Stored chunks of a file whose index entry is current, so a text search can use them instead of the file itself.
async function indexedChunks(plugin, file) {
  const state = await plugin.loadIndexState();
  const entry = state.files[file.path];
  if (state.config !== plugin.indexConfig() || !Array.isArray(entry) || !file.stat ||
      entry[0] !== file.stat.mtime || entry[1] !== file.stat.size) return null;
  const { store } = plugin.knowledge();
  return typeof store.chunksForPath === "function" ? store.chunksForPath(file.path) : null;
}

function textSearchOptions(plugin) {
  const megabytes = Number(plugin.settings.textSearchMaxFileMB);
  return {
    maxRe2FileBytes: Number.isFinite(megabytes) && megabytes > 0 ? Math.floor(megabytes * 1024 * 1024) : 0,
    largeFileFallbacks: sanitizeLargeFileFallbacks(plugin.settings.textSearchLargeFileFallbacks),
    indexedChunks: file => plugin.indexedChunks(file)
  };
}

function addIndexFileActions(plugin, menu, file) {
  if (!file?.extension || !isSupportedFile(file, plugin.settings.includeBinaryFiles === true)) return;
  const path = file.path;
  menu.addItem(item => item.setTitle(t("jobs.prioritizeIndexing")).setIcon("arrow-up")
    .setDisabled(!plugin.indexJobs.canPrioritize(path)).onClick(() => plugin.indexJobs.prioritize(path)));
  menu.addItem(item => item.setTitle(t("jobs.forceReindex")).setIcon("refresh-cw")
    .onClick(() => plugin.forceFileIndex(path)));
}

async function forceFileIndex(plugin, path) {
  if (plugin.unloading) return;
  const file = plugin.app.vault.getAbstractFileByPath(path);
  if (!file?.extension || !isSupportedFile(file, plugin.settings.includeBinaryFiles === true)) {
    new Notice(t("jobs.fileUnavailable"));
    return;
  }
  if (plugin.indexJobs.force(file)) {
    new Notice(t("jobs.forceQueued", { path }));
    return;
  }
  (plugin.pendingForcedFiles ??= new Map()).set(path, file);
  await plugin.drainForcedIndex();
}

function resolveSupportedFile(plugin, path) {
  const file = plugin.app?.vault?.getAbstractFileByPath?.(path);
  if (!file?.extension || !isSupportedFile(file, plugin.settings.includeBinaryFiles === true)) {
    throw new Error("The requested vault file is unavailable or its file type is disabled.");
  }
  return file;
}

async function fileIndexStatus(plugin, file) {
  if (!file.stat || typeof file.stat.mtime !== "number" || typeof file.stat.size !== "number") return "unknown";
  const state = await plugin.loadIndexState();
  const config = plugin.indexConfig();
  if (state.config && state.config !== config) return "unknown";
  const entry = state.files?.[file.path];
  if (!Array.isArray(entry)) return "not_indexed";
  return entry[0] === file.stat.mtime && entry[1] === file.stat.size ? "current" : "stale";
}

async function inspectFileEmbedding(plugin, path) {
  const file = plugin.resolveSupportedFile(path);
  const indexStatus = await plugin.fileIndexStatus(file);
  const queuedPending = !!plugin.pendingForcedFiles?.has(file.path);
  const latest = plugin.indexJobs?.latestJob(file.path) ?? null;
  const jobStatus = queuedPending ? "queued" : latest?.status ?? null;
  const prioritized = queuedPending ? true : !!latest?.prioritized;
  return {
    path: file.path,
    extension: file.extension,
    size: typeof file.stat?.size === "number" ? file.stat.size : null,
    mtime: typeof file.stat?.mtime === "number" ? file.stat.mtime : null,
    indexStatus,
    jobStatus,
    prioritized
  };
}

async function prioritizeFileEmbedding(plugin, path) {
  if (plugin.unloading) throw new Error("Indexing is unavailable while the plugin is unloading.");
  const file = plugin.resolveSupportedFile(path);
  const latest = plugin.indexJobs?.latestJob(file.path) ?? null;
  if (plugin.indexJobs?.queue?.has(file.path)) {
    plugin.indexJobs.prioritize(file.path);
    return { path: file.path, status: "queued", jobStatus: "queued", prioritized: true };
  }
  if (plugin.pendingForcedFiles?.has(file.path)) {
    return { path: file.path, status: "queued", jobStatus: "queued", prioritized: true };
  }
  if (latest && (latest.status === "running" || latest.status === "saving")) {
    return { path: file.path, status: latest.status, jobStatus: latest.status, prioritized: !!latest.prioritized };
  }
  const indexStatus = await plugin.fileIndexStatus(file);
  if (indexStatus === "current") {
    return {
      path: file.path,
      status: "already_current",
      indexStatus,
      jobStatus: latest?.status ?? null,
      prioritized: false
    };
  }
  if (plugin.indexJobs?.force(file)) {
    return { path: file.path, status: "queued", jobStatus: "queued", prioritized: true };
  }
  (plugin.pendingForcedFiles ??= new Map()).set(file.path, file);
  void plugin.drainForcedIndex();
  return { path: file.path, status: "queued", jobStatus: "queued", prioritized: true };
}

async function drainForcedIndex(plugin) {
  if (plugin.indexing || plugin.unloading || !plugin.pendingForcedFiles?.size) return;
  const files = [...plugin.pendingForcedFiles.values()];
  plugin.pendingForcedFiles.clear();
  await plugin.runIndex({ forcedFiles: files });
}

async function indexChatAttachment(plugin, path) {
  if (plugin.indexing) throw new Error("Indexing is already running. Retry after it completes.");
  plugin.indexing = true;
  try {
    const file = plugin.app.vault.getAbstractFileByPath(path);
    await plugin.knowledge().indexAttachment(file);
  } finally {
    plugin.indexing = false;
    void plugin.drainForcedIndex();
  }
}

async function runIndex(plugin, { auto = false, full = false, forcedFiles = null } = {}) {
  if (plugin.indexing) { if (!auto) new Notice("Indexing is already running."); return; }
  plugin.indexing = true;
  let state;
  const now = Date.now();
  diagnostic("Indexing started", { auto, full });
  try {
    state = await plugin.loadIndexState();
    const config = plugin.indexConfig();
    if (state.config !== config) {
      state.config = config;
      state.files = {};
      state.lastFull = 0;
      if (!forcedFiles) full = true;
    }
    if (!auto && !forcedFiles) new Notice(full ? "Full indexing of vault..." : "Indexing changed notes...");
    const kb = plugin.knowledge();
    const { settings } = kb.store;
    const destination = settings.vectorStore === "chroma"
      ? `ChromaDB (${settings.chromaUrl}, tenant: ${settings.chromaTenant}, database: ${settings.chromaDatabase}, collection: ${settings.collection})`
      : settings.vectorStore === "sqlite"
        ? `SQLite (${kb.store.databasePath}, collection: ${settings.collection})`
        : `Built-in (${kb.store.filePath}, collection: ${settings.collection})`;
    const initialForced = new Map((forcedFiles ?? []).map(file => [file.path, file]));
    for (const [path, file] of plugin.pendingForcedFiles ?? []) initialForced.set(path, file);
    plugin.pendingForcedFiles?.clear();
    const count = await kb.index({ state, full, destination, signal: plugin.shutdown?.signal,
      forcedFiles: [...initialForced.values()], onlyForced: !!forcedFiles,
      ...(auto && { requestApproval: async () => false }) });
    diagnostic("Indexing completed", { changed: kb.changed, notes: count, durationMs: Date.now() - now });
    if (full) state.lastFull = now;
    if (kb.skipped) new Notice(t("jobs.skippedFiles", { count: kb.skipped }));
    if (forcedFiles) new Notice(t("jobs.reindexedFiles", { count: kb.changed - kb.skipped }));
    else if (!auto) new Notice(`Indexed ${kb.changed - kb.skipped} changed of ${count} notes.`);
  } catch (error) {
    diagnostic("Indexing failed; see notice or API error for details",
      { auto, full, durationMs: Date.now() - now, ...failureDetails(error) }, true);
    new Notice(`${auto ? "Scheduled i" : "I"}ndexing failed: ${error.message}`);
  }
  finally {
    if (state) {
      if (!forcedFiles) state.lastRun = now;
      try { await plugin.saveIndexState(); } catch (_) { /* state is rebuilt by a later full index */ }
    }
    plugin.indexing = false;
    await plugin.drainForcedIndex();
  }
}

module.exports = {
  CHUNK_VERSION, indexStatePath, loadIndexState, saveIndexState, indexConfig, tickIndex, resetCollection,
  knowledge, createKnowledge, indexedChunks, textSearchOptions, addIndexFileActions, forceFileIndex,
  resolveSupportedFile, fileIndexStatus, inspectFileEmbedding, prioritizeFileEmbedding, drainForcedIndex,
  indexChatAttachment, runIndex
};
