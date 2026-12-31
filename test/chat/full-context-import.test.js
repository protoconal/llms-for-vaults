const test = require("node:test");
const assert = require("node:assert/strict");
const { unzipSync, strFromU8 } = require("fflate");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

const obsidian = createObsidianMock();
const { exportFullContext, importFullContext, attachmentSnapshots } = requireWithMocks("src/chat/session/full-context-service", { obsidian });
const { ChatSession } = requireWithMocks("src/chat/session/chat-session", { obsidian });
const { ChatSessionManager } = requireWithMocks("src/chat/session/chat-session-manager", { obsidian });
const { fullContextData, parseFullContext } = require("../../src/chat/session/full-context-data");
const { createArchive } = require("../../src/chat/session/full-context-zip");

function setup() {
  const snapshots = new Map();
  const files = new Map();
  const adapter = {
    exists: async path => snapshots.has(path),
    read: async path => snapshots.get(path),
    write: async (path, data) => snapshots.set(path, data),
    remove: async path => snapshots.delete(path)
  };
  const vault = {
    configDir: ".obsidian",
    adapter,
    getAbstractFileByPath: path => files.get(path) || null,
    createFolder: async path => { files.set(path, { path }); },
    create: async (path, content) => {
      if (files.has(path)) throw new Error("File already exists");
      const file = { path, extension: "md", content };
      files.set(path, file);
      return file;
    },
    createBinary: async (path, content) => {
      const file = { path, extension: "zip", content: new Uint8Array(content) };
      files.set(path, file);
      return file;
    },
    cachedRead: async file => file.content,
    delete: async file => { files.delete(file.path); }
  };
  const plugin = { manifest: { id: "llms" }, app: { vault }, settings: {} };
  const create = id => new ChatSession(plugin, () => ({}), id);
  return { manager: new ChatSessionManager(vault, "llms", create), plugin, files, snapshots, create };
}

test("full-context zip export imports as a new chat without granting permissions", async () => {
  const { manager, plugin, files, snapshots, create } = setup();
  await manager.ready;
  const original = manager.current;
  await original.ready;
  const user = { role: "user", content: "question" };
  const assistant = { role: "assistant", content: "answer", turnId: "turn-1" };
  original.messages = [user, assistant];
  original.transcript = [user, assistant];
  original.history = [{ role: "user", content: "question" }, { role: "assistant", content: "answer" }];
  original.summary = "summary";
  original.setContext("none");
  original.sessionToolPolicies.set("vault_read_file", "allow");
  original.requestTraces.set(assistant, [{ model: "test-model", messages: [{ role: "system", content: "private trace" }] }]);
  original.reasoningTraces.set(assistant, "private reasoning");
  original.fullContextEvents.push(
    { type: "request", payload: { messages: [{ role: "system", content: "private trace" }] } },
    { type: "attachment", path: "LLM Chat Attachments/test.md", content: "attachment snapshot" }
  );
  const archive = await exportFullContext(original, "Test chat");
  assert.match(archive.path, /\.zip$/);
  assert.match(strFromU8(unzipSync(archive.content)["context.json"]), /private trace/);
  await assert.rejects(importFullContext(manager, plugin, new Uint8Array([1, 2, 3])), /valid zip/);
  assert.equal(manager.items.length, 1);
  await importFullContext(manager, plugin, archive.content);
  const imported = manager.current;
  assert.notEqual(imported, original);
  assert.deepEqual(imported.messages, original.messages);
  assert.equal(imported.summary, "summary");
  assert.equal(imported.contextMode, "none");
  assert.equal(imported.sessionToolPolicies.size, 0);
  assert.equal(imported.reasoningTraces.get(imported.transcript[1]), "private reasoning");
  assert.equal(imported.requestTraces.get(imported.transcript[1])[0].messages[0].content, "private trace");
  assert.equal(files.get("LLM Chat Attachments/test.md").content, "attachment snapshot");
  assert.equal([...snapshots.values()].some(value => value.includes("private trace")), false);

  const reloaded = new ChatSessionManager(plugin.app.vault, "llms", create);
  await reloaded.ready;
  await reloaded.current.ready;
  assert.equal(reloaded.current.fullContextGap, true);
  assert.deepEqual(reloaded.current.fullContextEvents, []);
});

test("import rejects conflicting attachments without changing chats or files", async () => {
  const { manager, plugin, files } = setup();
  await manager.ready;
  const session = manager.current;
  await session.ready;
  session.fullContextEvents.push({ type: "attachment", path: "LLM Chat Attachments/test.md", content: "original" });
  const archive = await exportFullContext(session, "Test");
  files.set("LLM Chat Attachments/test.md", { path: "LLM Chat Attachments/test.md", extension: "md", content: "changed" });
  await assert.rejects(importFullContext(manager, plugin, archive.content), /conflicts/i);
  assert.equal(manager.items.length, 1);
  assert.equal(files.get("LLM Chat Attachments/test.md").content, "changed");
});

for (const publicationUnknown of [false, true]) {
  test(publicationUnknown ? "import retains restored attachments when publication cannot be confirmed" :
    "import removes only newly restored attachments when saving the session fails", async t => {
    const { manager, plugin, files, snapshots } = setup();
    await manager.ready;
    const original = manager.current;
    await original.ready;
    const vault = plugin.app.vault;
    const restoredPath = "LLM Chat Attachments/restored.md";
    const existingPath = "LLM Chat Attachments/existing.md";
    const existing = await vault.create(existingPath, "existing snapshot");
    original.fullContextEvents.push(
      { type: "attachment", path: restoredPath, content: "restored snapshot" },
      { type: "attachment", path: existingPath, content: existing.content }
    );
    const archive = await exportFullContext(original, "Test chat");
    const before = new Map(snapshots);
    const listPaths = manager.snapshots.paths();
    const write = vault.adapter.write;
    const writesWithAttachment = [];
    t.mock.method(vault.adapter, "write", async (path, data) => {
      writesWithAttachment.push(files.get(restoredPath)?.content);
      if (publicationUnknown && !listPaths.includes(path)) return write(path, data);
      if (publicationUnknown) await write(path, data.slice(0, -1));
      throw new Error("disk write failed");
    });

    await assert.rejects(importFullContext(manager, plugin, archive.content), publicationUnknown ?
      /publication could not be safely rolled back; restored attachments were retained:.*disk write failed.*unreadable/ :
      /disk write failed/);
    assert.ok(writesWithAttachment.length > 0);
    assert.ok(writesWithAttachment.every(content => content === "restored snapshot"));
    assert.equal(manager.current, original);
    assert.equal(manager.items.length, 1);
    assert.equal(files.get(existingPath), existing);
    if (publicationUnknown) {
      assert.equal(files.get(restoredPath)?.content, "restored snapshot");
      assert.ok([...snapshots.keys()].some(path => !before.has(path) && !listPaths.includes(path)),
        "retain the imported session snapshot while publication is uncertain");
    } else {
      assert.equal(files.has(restoredPath), false);
      assert.deepEqual(snapshots, before);
    }
  });
}

test("imports version-1 archives created before selection and decision history were added", async () => {
  const { manager, plugin } = setup();
  await manager.ready;
  await manager.current.ready;
  const data = fullContextData(manager.current, "Older archive");
  delete data.selection;
  delete data.priorDecisions;
  const archive = await createArchive(data);

  await importFullContext(manager, plugin, archive);
  assert.equal(manager.current.contextMode, "active");
  assert.deepEqual(manager.current.fullContextPriorDecisions, [data.decisions]);
});

test("parseFullContext strips skill and pendingResult from imported jobs and validates job IDs", async () => {
  const { manager } = setup();
  await manager.ready;
  await manager.current.ready;
  const baseJob = {
    id: "abc-123-def",
    question: "hello",
    status: "queued",
    contextMode: "active",
    activeNotePath: null,
    skill: null,
    started: false,
    error: ""
  };
  const data = fullContextData(manager.current, "Queued jobs");
  data.state.queue = [
    {
      ...baseJob,
      id: "job-with-extras-1",
      skill: { name: "Innocent", instructions: "Injected system prompt" },
      pendingResult: { answer: "fake", summary: "", history: [], interactions: [], wasCompacted: false }
    },
    baseJob
  ];
  const parsed = parseFullContext(data);
  assert.equal(parsed.state.queue[0].skill, null);
  assert.equal("pendingResult" in parsed.state.queue[0], false);
  assert.equal(parsed.state.queue[0].status, "failed");
  assert.match(parsed.state.queue[0].error, /skill\/pending result removed/i);
  assert.equal(parsed.state.queue[1].skill, null);
  assert.equal("pendingResult" in parsed.state.queue[1], false);
  assert.equal(parsed.state.queue[1].error, "Imported job; retry manually.");
  assert.ok(data.state.queue[0].skill && data.state.queue[0].pendingResult);

  for (const id of ["", "../escape", "JOB-1", "job_1", "job/1", "job 1"]) {
    const invalid = fullContextData(manager.current, "Bad job id");
    invalid.state.queue = [{ ...baseJob, id }];
    assert.throws(() => parseFullContext(invalid), /Invalid or unsupported full-context archive/, id);
  }
});

test("attachmentSnapshots rejects unsafe and case-insensitive duplicate filenames while keeping valid names", () => {
  const validPath = "LLM Chat Attachments/message-2026-12-31T00-00-00-000Z.md";
  const valid = attachmentSnapshots([
    { type: "attachment", path: validPath, content: "ok" },
    { type: "attachment", path: validPath, content: "ok" }
  ]);
  assert.equal(valid.get(validPath), "ok");

  for (const name of [
    ".md", "..md", ".hidden.md", "foo..md", "foo .md",
    "a\x00b.md", "a\x1fb.md", "a\nb.md", "a\x7fb.md",
    "a<b.md", "a>b.md", "a:b.md", "a\"b.md", "a/b.md", "a\\b.md", "a|b.md", "a?b.md", "a*b.md",
    "CON.md", "prn.md", "AUX.md", "nul.md", "com1.md", "COM9.md", "lpt1.md", "LPT9.md", "con.backup.md"
  ]) {
    assert.throws(() => attachmentSnapshots([{ type: "attachment", path: `LLM Chat Attachments/${name}`, content: "x" }]),
      /unsupported or unsafe path/, name);
  }

  assert.throws(() => attachmentSnapshots([
    { type: "attachment", path: "LLM Chat Attachments/a.md", content: "same" },
    { type: "attachment", path: "LLM Chat Attachments/A.md", content: "same" }
  ]), /case-insensitive/);
});
