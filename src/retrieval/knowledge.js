const { isArchivePath } = require("../vault/archive-path");
const { diagnostic, failureDetails } = require("../shared/diagnostics");

const { CHUNK_SIZE, EMBEDDING_BATCH_SIZE } = require("../shared/constants");
const { extractFileText, isSupportedFile, vaultFiles } = require("../vault/file-text");
const { approveEmbedding } = require("./embedding-privacy");
const { abortError } = require("../models/http");
const { DEFAULT_PRIORITY_BOOST, normalizeMinScore, rankResults } = require("./scoring");

const EMBEDDING_CONCURRENCY = 3;
const UPSERT_BATCH_BYTES = 4 * 1024 * 1024;
const SEARCH_RESULTS = 5;
const SEARCH_OVERFETCH = 3;
const FLUSH_INTERVAL_MS = 60 * 1000;
// A periodic flush waits at least this many times as long as the previous flush took. The built-in store rewrites its
// whole file on every flush, so for large indexes this keeps flushing to about 5% of the run instead of dominating it.
const FLUSH_COST_RATIO = 20;

const MIN_CHUNK_SIZE = CHUNK_SIZE / 2;
// Boundaries in order of preference: sentence or line end, then comma-like punctuation, then any whitespace.
const BOUNDARIES = [
  /[.!?…]["')\]”’]*\s+|[。！？]["')\]”’」』]*|\n+/g,
  /[,;:，、；：]\s*/g,
  /\s+/g
];

// End offset of the last boundary in `window` that leaves at least MIN_CHUNK_SIZE characters, or -1.
function lastBoundary(window, pattern) {
  let end = -1;
  pattern.lastIndex = 0;
  for (let match; (match = pattern.exec(window));) {
    const stop = match.index + match[0].length;
    if (stop >= MIN_CHUNK_SIZE) end = stop;
  }
  return end;
}

// Chunks hold at most CHUNK_SIZE characters, are contiguous, and are identified by `path:startOffset`.
/** @returns {import("../shared/types").Chunk[]} */
function chunkNote(path, text) {
  const chunks = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + CHUNK_SIZE, text.length);
    if (end < text.length) {
      const window = text.slice(start, end);
      let cut = -1;
      for (const pattern of BOUNDARIES) if ((cut = lastBoundary(window, pattern)) > 0) break;
      if (cut > 0) end = start + cut;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    const content = text.slice(start, end);
    if (content.trim()) chunks.push({ id: `${path}:${start}`, path, text: content });
    start = end;
  }
  return chunks;
}

function upsertEntryBytes(chunk, vector) {
  return (chunk.id.length + chunk.path.length + chunk.text.length) * 3 + (vector?.length || 0) * 20;
}

class KnowledgeBase {
  /** @param {import("../shared/types").VectorStore} store */
  constructor(vault, models, store, jobs = null, { includeBinaryFiles = false, embeddingPrivacy = null, requestApproval = null,
    minScore = 0, priorityBoost = DEFAULT_PRIORITY_BOOST } = {}) {
    this.vault = vault;
    this.models = models;
    this.store = store;
    this.jobs = jobs;
    this.includeBinaryFiles = includeBinaryFiles;
    this.embeddingPrivacy = embeddingPrivacy;
    this.requestApproval = requestApproval;
    this.minScore = normalizeMinScore(minScore);
    this.priorityBoost = Number.isFinite(Number(priorityBoost)) ? Math.max(0, Number(priorityBoost)) : DEFAULT_PRIORITY_BOOST;
  }
  // `staleCandidates` are the stored chunk IDs for this file; those no longer produced by the file are deleted.
  async indexFile(file, staleCandidates, requestApproval = this.requestApproval, signal = undefined) {
    const chunks = chunkNote(file.path, await extractFileText(this.vault, file));
    if (chunks.length && this.embeddingPrivacy && !await approveEmbedding(this.embeddingPrivacy,
      chunks.map(chunk => chunk.text), { type: "file", path: file.path }, requestApproval, { signal })) return false;
    const batches = [];
    for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH_SIZE) {
      batches.push(chunks.slice(start, start + EMBEDDING_BATCH_SIZE));
    }
    const embedBatch = async (batch, number) => {
      diagnostic("Embedding batch started", { batch: number, batchSize: batch.length, totalChunks: chunks.length });
      try {
        return await this.models.embed(batch.map(c => c.text), "document", { signal });
      } catch (error) {
        diagnostic("Embedding batch failed", { batch: number, batchSize: batch.length, totalChunks: chunks.length,
          ...failureDetails(error) }, true);
        throw error;
      }
    };
    const vectors = [];
    for (let first = 0; first < batches.length; first += EMBEDDING_CONCURRENCY) {
      const group = batches.slice(first, first + EMBEDDING_CONCURRENCY);
      for (const result of await Promise.all(group.map((batch, offset) => embedBatch(batch, first + offset + 1)))) {
        vectors.push(...result);
      }
    }
    for (let start = 0; start < chunks.length;) {
      let end = start, bytes = 0;
      while (end < chunks.length && end - start < EMBEDDING_BATCH_SIZE) {
        const next = upsertEntryBytes(chunks[end], vectors[end]);
        if (end > start && bytes + next > UPSERT_BATCH_BYTES) break;
        bytes += next;
        end++;
      }
      await this.store.upsert(
        start === 0 && end === chunks.length ? chunks : chunks.slice(start, end),
        start === 0 && end === chunks.length ? vectors : vectors.slice(start, end)
      );
      start = end;
    }
    const newIds = new Set(chunks.map(c => c.id));
    await this.store.delete(staleCandidates.filter(id => !newIds.has(id)));
    return newIds;
  }
  async indexAttachment(file, requestApproval = this.requestApproval) {
    if (!file || file.extension !== "md" || isArchivePath(file.path)) throw new Error("Attachment note is unavailable.");
    const ids = (await this.store.list()).filter(e => e.path === file.path).map(e => e.id);
    if (!await this.indexFile(file, ids, requestApproval)) {
      throw new Error("Attachment indexing skipped: embedding content was not approved.");
    }
    if (typeof this.store.flush === "function") await this.store.flush();
  }
  // With `state` ({ files: { path: [mtime, size] } }) only files whose TFile.stat changed are
  // re-embedded, unless `full`; a fingerprint is recorded only after that file is fully stored.
  async index({ state = null, full = false, destination = null, requestApproval = this.requestApproval,
    signal = undefined, forcedFiles = [], onlyForced = false } = {}) {
    const files = onlyForced ? [] : vaultFiles(this.vault, this.includeBinaryFiles);
    const paths = new Set(files.map(f => f.path));
    const print = f => f.stat ? [f.stat.mtime, f.stat.size] : null;
    const known = state && !full ? state.files : {};
    const changed = files.filter(f => { const p = print(f), k = known[f.path]; return !(p && k && p[0] === k[0] && p[1] === k[1]); });
    const removed = state && !onlyForced ? Object.keys(state.files).filter(p => !paths.has(p)) : [];
    forcedFiles = forcedFiles.filter(file => isSupportedFile(file, this.includeBinaryFiles));
    this.changed = 0;
    this.skipped = 0;
    const jobs = this.jobs?.begin(changed, destination, forcedFiles);
    const work = jobs ? null : [...new Map([...forcedFiles, ...changed].map(file => [file.path, file])).values()];
    if ((onlyForced || (state && !full)) && !(jobs ?? work).length && !removed.length) {
      this.jobs?.end();
      return files.length;
    }
    const needsFlush = typeof this.store.flush === "function";
    let persistedFiles = needsFlush && state ? { ...state.files } : null;
    const pendingFingerprints = needsFlush && state ? new Map() : null;
    const saving = [];
    const completeSavedJobs = () => {
      if (pendingFingerprints) {
        for (const [savedPath, savedFingerprint] of pendingFingerprints) {
          if (savedFingerprint) state.files[savedPath] = savedFingerprint;
          else delete state.files[savedPath];
        }
        pendingFingerprints.clear();
      }
      for (const job of saving) this.jobs.update(job, "completed");
      saving.length = 0;
    };
    let activeJob = null;
    try {
      const existing = await this.store.list();
      if (!onlyForced) {
        const archives = existing.filter(e => isArchivePath(e.path)).map(e => e.id);
        if (archives.length) await this.store.delete(archives);
      }
      const idsByPath = new Map();
      for (const entry of existing) {
        if (typeof entry.path !== "string") continue;
        const ids = idsByPath.get(entry.path);
        if (ids) ids.push(entry.id); else idsByPath.set(entry.path, [entry.id]);
      }
      let lastFlush = Date.now();
      let flushCost = 0;
      for (let index = 0; ; index++) {
        if (signal?.aborted) throw abortError("Indexing cancelled.");
        activeJob = this.jobs?.next();
        const file = activeJob?.file ?? work?.[index];
        if (!file) break;
        const path = activeJob?.path ?? file.path;
        this.changed++;
        if (activeJob && (!isSupportedFile(file, this.includeBinaryFiles) || file.path !== path ||
            (activeJob.forced && this.vault.getAbstractFileByPath && this.vault.getAbstractFileByPath(path) !== file))) {
          this.skipped++;
          this.jobs.update(activeJob, "skipped", "File is no longer available for indexing.");
          activeJob = null;
          continue;
        }
        if (activeJob) this.jobs.update(activeJob, "running");
        const fingerprint = print(file);
        const newIds = await this.indexFile(file, idsByPath.get(path) || [],
          activeJob?.forced ? this.requestApproval : requestApproval, signal);
        if (!newIds) {
          this.skipped++;
          if (state && full) delete state.files[path];
          if (activeJob) this.jobs.update(activeJob, "skipped", "Embedding content was not approved.");
          activeJob = null;
          continue;
        }
        if (activeJob?.forced) paths.add(path);
        idsByPath.set(path, [...newIds]);
        if (state) {
          if (pendingFingerprints) pendingFingerprints.set(path, fingerprint);
          else if (fingerprint) state.files[path] = fingerprint;
          else delete state.files[path];
        }
        if (activeJob) {
          if (needsFlush) {
            saving.push(activeJob);
            this.jobs.update(activeJob, "saving");
          } else {
            this.jobs.update(activeJob, "completed");
          }
        }
        activeJob = null;
        // A long run persists periodically so an interruption does not discard all embedding work.
        if (needsFlush && Date.now() - lastFlush >= Math.max(FLUSH_INTERVAL_MS, flushCost * FLUSH_COST_RATIO)) {
          const started = Date.now();
          await this.store.flush();
          lastFlush = Date.now();
          flushCost = lastFlush - started;
          completeSavedJobs();
          if (state) persistedFiles = { ...state.files };
        }
      }
      this.jobs?.end();
      if (!onlyForced) {
        await this.store.delete(existing.filter(e => typeof e.path === "string" && !isArchivePath(e.path) && !paths.has(e.path)).map(e => e.id));
        for (const path of removed) if (!paths.has(path)) delete state.files[path];
      }
    } catch (error) {
      this.jobs?.end();
      if (activeJob) this.jobs.update(activeJob, "failed", error.message);
      for (const job of jobs ?? []) if (job.status === "queued") this.jobs.update(job, "not started");
      throw error;
    } finally {
      try {
        if (needsFlush) await this.store.flush();
        completeSavedJobs();
      } catch (error) {
        if (pendingFingerprints) pendingFingerprints.clear();
        if (state) state.files = persistedFiles;
        for (const job of saving) this.jobs.update(job, "failed", `Could not persist the index: ${error.message}`);
        // eslint-disable-next-line no-unsafe-finally -- a failed persist supersedes any earlier indexing error
        throw error;
      }
    }
    return files.length;
  }
  resolveMinScore(minScore, skipCutoff) {
    if (skipCutoff) return 0;
    return minScore === undefined ? this.minScore : normalizeMinScore(minScore);
  }
  async embedQuery(query, requestApproval, signal) {
    if (this.embeddingPrivacy && !await approveEmbedding(this.embeddingPrivacy, [query],
      { type: "query" }, requestApproval, { signal })) {
      throw new Error("Embedding query blocked: content was not approved.");
    }
    const [vector] = await this.models.embed([query], "query", { signal });
    return vector;
  }
  async search(query, requestApproval = this.requestApproval, { signal = undefined, limit = SEARCH_RESULTS,
    minScore = undefined, skipCutoff = false, includeScores = false } = {}) {
    const vector = await this.embedQuery(query, requestApproval, signal);
    const cutoff = this.resolveMinScore(minScore, skipCutoff);
    const needScores = includeScores || cutoff > 0;
    // Archived or disabled-type chunks are dropped after the store ranks them, so ask for spares to still return
    // `limit` results when some are filtered out.
    const raw = needScores
      ? await this.store.search(vector, limit * SEARCH_OVERFETCH, { includeScores: true })
      : await this.store.search(vector, limit * SEARCH_OVERFETCH);
    const supported = raw.filter(result => isSupportedFile({ path: result.path }, this.includeBinaryFiles));
    if (!needScores) return supported.slice(0, limit);
    return rankResults(supported, { minScore: cutoff, limit }).map(entry => {
      const base = { path: entry.item.path, text: entry.item.text };
      return includeScores && entry.rawScore !== null ? { ...base, score: entry.rawScore } : base;
    });
  }
  async adjustedSearch(query, requestApproval = this.requestApproval, { signal = undefined, limit = SEARCH_RESULTS,
    minScore = undefined, skipCutoff = false, priorityPaths = [], pinnedPaths = [],
    priorityBoost = undefined, includeScores = false } = {}) {
    const vector = await this.embedQuery(query, requestApproval, signal);
    const cutoff = this.resolveMinScore(minScore, skipCutoff);
    const boost = priorityBoost === undefined ? this.priorityBoost : Math.max(0, Number(priorityBoost) || 0);
    const normalizedPriority = [...new Set([...(Array.isArray(priorityPaths) ? priorityPaths : []), ...(Array.isArray(pinnedPaths) ? pinnedPaths : [])])];
    const pinnedSet = new Set(Array.isArray(pinnedPaths) ? pinnedPaths : []);
    // Fetch a wider candidate pool so boosted and pinned notes have a chance to enter the ranking.
    const fetchLimit = Math.min(1000, Math.max(limit * SEARCH_OVERFETCH, normalizedPriority.length ? limit * 10 : limit * SEARCH_OVERFETCH));
    const raw = await this.store.search(vector, fetchLimit, { includeScores: true });
    const supported = raw.filter(result => isSupportedFile({ path: result.path }, this.includeBinaryFiles));
    const ranked = rankResults(supported, { minScore: cutoff, priorityPaths: normalizedPriority, priorityBoost: boost, limit });
    const includedPinned = new Set(ranked.filter(entry => pinnedSet.has(entry.item.path)).map(entry => entry.item.path));
    const results = ranked.map(entry => ({
      path: entry.item.path,
      text: entry.item.text,
      ...(pinnedSet.has(entry.item.path) && { pinned: true }),
      ...(entry.prioritized && { prioritized: true }),
      ...(includeScores && entry.rawScore !== null && { score: entry.rawScore }),
      ...(includeScores && entry.adjustedScore !== null && { adjustedScore: entry.adjustedScore })
    }));
    // Ensure every requested pinned note contributes its best matching excerpt (from candidates or first chunk fallback).
    for (const pinnedPath of pinnedSet) {
      if (includedPinned.has(pinnedPath) || !isSupportedFile({ path: pinnedPath }, this.includeBinaryFiles)) continue;
      const candidate = supported.find(item => item.path === pinnedPath);
      if (candidate) {
        results.push({
          path: candidate.path,
          text: candidate.text,
          pinned: true,
          prioritized: true,
          ...(includeScores && typeof candidate.score === "number" && { score: candidate.score })
        });
        continue;
      }
      if (typeof this.store.chunksForPath === "function") {
        const chunks = await this.store.chunksForPath(pinnedPath);
        if (chunks.length) {
          results.push({ path: pinnedPath, text: chunks[0].text, pinned: true, prioritized: true, fallbackExcerpt: true });
        }
      }
    }
    return results;
  }
}

module.exports = { KnowledgeBase, chunkNote };
