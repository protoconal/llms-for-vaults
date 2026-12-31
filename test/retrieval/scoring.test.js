const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

const obsidian = createObsidianMock({
  requestUrl: async args => requestHandler(args)
});
let requestHandler = async () => ({ status: 500, json: {} });
const { cosineSimilarity, rankResults } = require("../../src/retrieval/scoring");
const { KnowledgeBase } = requireWithMocks("src/retrieval/knowledge", { obsidian });
const { LocalStore, releaseLocalStores } = requireWithMocks("src/retrieval/localstore", { obsidian });
const { ChromaStore } = requireWithMocks("src/retrieval/chromastore", { obsidian });
const { contextMessage } = require("../../src/tools/vault-tools");
const { DEFAULTS } = require("../../src/settings/settings-schema");

test("cosineSimilarity computes exact cosine similarity", () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.ok(Math.abs(cosineSimilarity([3, 4], [3, 4]) - 1) < 1e-12);
  assert.equal(cosineSimilarity([1], [1, 2]), null);
});

test("rankResults applies priority boost before cutoff and preserves store order when no priority is set", () => {
  const candidates = [
    { path: "a.md", text: "A", score: 0.50 },
    { path: "b.md", text: "B", score: 0.42 },
    { path: "c.md", text: "C", score: 0.25 }
  ];
  assert.deepEqual(
    rankResults(candidates, { minScore: 0.45, limit: 5 }).map(entry => entry.item.path),
    ["a.md"]
  );
  assert.deepEqual(
    rankResults(candidates, { minScore: 0.45, priorityPaths: ["b.md"], priorityBoost: 0.15, limit: 5 }).map(entry => entry.item.path),
    ["b.md", "a.md"]
  );
});

test("LocalStore returns cosine scores when includeScores is true and omits them by default", async t => {
  t.after(releaseLocalStores);
  const files = new Map();
  const adapter = {
    exists: async path => files.has(path),
    read: async path => { if (!files.has(path)) throw new Error("ENOENT"); return files.get(path); },
    write: async (path, data) => { files.set(path, data); },
    mkdir: async () => {},
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); }
  };
  const store = new LocalStore({ ...DEFAULTS, collection: "scores" }, adapter, ".obsidian/scores-vectors.json");
  await store.upsert(
    [{ id: "a:0", path: "a.md", text: "alpha" }, { id: "b:0", path: "b.md", text: "beta" }],
    [[1, 0], [0.5, Math.sqrt(0.75)]]
  );
  const plain = await store.search([1, 0], 2);
  assert.equal("score" in plain[0], false);
  const scored = await store.search([1, 0], 2, { includeScores: true });
  assert.ok(Math.abs(scored[0].score - 1) < 1e-6);
  assert.ok(Math.abs(scored[1].score - 0.5) < 1e-6);
});

test("ChromaStore computes cosine similarity from returned embeddings when includeScores is true", async () => {
  requestHandler = async ({ url, body }) => {
    if (url.endsWith("/collections")) return { status: 200, json: { id: "col-1" } };
    const parsed = JSON.parse(body);
    assert.deepEqual(parsed.include, ["documents", "metadatas", "embeddings"]);
    return {
      status: 200,
      json: {
        documents: [["exact", "orthogonal"]],
        metadatas: [[{ path: "a.md" }, { path: "b.md" }]],
        embeddings: [[[1, 0], [0, 1]]]
      }
    };
  };
  const store = new ChromaStore({ ...DEFAULTS });
  const results = await store.search([1, 0], 2, { includeScores: true });
  assert.equal(results[0].score, 1);
  assert.equal(results[1].score, 0);
});

test("KnowledgeBase applies cutoff, skipCutoff, priority boost, and pinned excerpt fallback", async () => {
  const store = {
    async search(_vector, _limit, options) {
      const rows = [
        { path: "top.md", text: "top text", score: 0.6 },
        { path: "boost.md", text: "boost text", score: 0.48 },
        { path: "low.md", text: "low text", score: 0.2 }
      ];
      return options?.includeScores ? rows : rows.map(({ path, text }) => ({ path, text }));
    },
    async chunksForPath(path) {
      return path === "pin.md" ? [{ id: "pin.md:0", text: "pinned first chunk" }] : [];
    }
  };
  const kb = new KnowledgeBase({}, { embed: async () => [[1, 0]] }, store, null, { minScore: 0.55, priorityBoost: 0.15 });
  assert.deepEqual((await kb.search("q")).map(r => r.path), ["top.md"]);
  assert.deepEqual((await kb.search("q", undefined, { skipCutoff: true })).map(r => r.path), ["top.md", "boost.md", "low.md"]);

  const adjusted = await kb.adjustedSearch("q", undefined, { priorityPaths: ["boost.md"], pinnedPaths: ["pin.md"] });
  assert.deepEqual(adjusted.map(r => r.path), ["boost.md", "top.md", "pin.md"]);
  assert.equal(adjusted[0].prioritized, true);
  assert.equal(adjusted[2].pinned, true);
  assert.equal(adjusted[2].fallbackExcerpt, true);

  const rendered = contextMessage(adjusted);
  assert.match(rendered, /PRIORITIZED EXCERPT/);
  assert.match(rendered, /PINNED EXCERPT - first chunk; note had no matching candidate/);
});
