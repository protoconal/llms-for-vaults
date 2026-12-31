const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

const obsidian = createObsidianMock();
const {
  isAutoNameEligible,
  sanitizeChatTitle,
  titleFromFirstMessage,
  generateChatTitle
} = require("../../src/chat/session/chat-naming");
const { ChatSessionManager } = requireWithMocks("src/chat/session/chat-session-manager", { obsidian });

function createMemoryManager(initial = null) {
  const files = new Map();
  if (initial) {
    files.set(".obsidian/plugins/llms-for-vaults/chat-sessions.a.json", JSON.stringify({
      generation: 1,
      items: initial.items,
      currentId: initial.currentId
    }));
  }
  const vault = {
    configDir: ".obsidian",
    adapter: {
      exists: async path => files.has(path),
      read: async path => files.get(path),
      write: async (path, data) => { files.set(path, data); },
      remove: async path => { files.delete(path); }
    }
  };
  const createSession = () => ({ subscribe() {}, loading: false, busy: false, processing: false, queue: [], storageError: "" });
  return { manager: new ChatSessionManager(vault, "llms-for-vaults", createSession), files };
}

test("sanitizeChatTitle trims markdown, quotes, punctuation and respects word boundaries", () => {
  assert.equal(sanitizeChatTitle("  # \"Project roadmap notes!\"  \nSecond line"), "Project roadmap notes");
  assert.equal(sanitizeChatTitle("   \n\t  "), "");
  assert.equal(sanitizeChatTitle("A very long title about Obsidian vault indexing and embeddings search", 35),
    "A very long title about Obsidian");
});

test("titleFromFirstMessage removes attached notes footer", () => {
  assert.equal(titleFromFirstMessage("Summarize my reading notes?\n\nAttached notes: [[a.md]], [[b.md]]"),
    "Summarize my reading notes");
  assert.equal(titleFromFirstMessage("Attached notes: [[a.md]]"), "Attached notes: [[a.md]]");
});

test("isAutoNameEligible preserves manual, auto-named and custom names", () => {
  assert.equal(isAutoNameEligible({ id: "default", name: "Chat 1" }), true);
  assert.equal(isAutoNameEligible({ id: "s-1", name: "Chat 12" }), true);
  assert.equal(isAutoNameEligible({ id: "default", name: "Chat 1", manualName: true }), false);
  assert.equal(isAutoNameEligible({ id: "default", name: "Chat 1", autoNamed: true }), false);
  assert.equal(isAutoNameEligible({ id: "default", name: "Custom Topic" }), false);
});

test("generateChatTitle blocks sensitive content silently and sanitizes model reply", async () => {
  let received;
  const models = {
    async chat(messages, options) {
      received = { messages, options };
      return "\"Vault Search Notes.\"";
    }
  };
  const title = await generateChatTitle(models, "How does search work?", "It uses cosine similarity.");
  assert.equal(title, "Vault Search Notes");
  assert.equal(typeof received.options.onSensitiveContent, "function");
  assert.equal(received.options.onSensitiveContent([]), false);
});

test("ChatSessionManager.autoRename persists autoNamed and never overwrites manual renames", async () => {
  const { manager } = createMemoryManager({
    items: [{ id: "default", name: "Chat 1" }],
    currentId: "default"
  });
  await manager.ready;
  assert.equal(await manager.autoRename("default", "First Auto Title"), true);
  assert.equal(manager.items[0].name, "First Auto Title");
  assert.equal(manager.items[0].autoNamed, true);

  assert.equal(await manager.autoRename("default", "Second Auto Title"), false);
  assert.equal(manager.items[0].name, "First Auto Title");

  await manager.create();
  const secondId = manager.currentId;
  await manager.rename(secondId, "Chat 2");
  assert.equal(manager.items.find(item => item.id === secondId).manualName, true);
  assert.equal(await manager.autoRename(secondId, "Should Not Replace"), false);
  assert.equal(manager.items.find(item => item.id === secondId).name, "Chat 2");
});
