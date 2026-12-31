const { Notice } = require("obsidian");
const { ArchivePicker, StaleArchiveError } = require("./archive");
const { compactConversation } = require("../loop/compaction");
const { abortError } = require("../../models/http");

async function saveArchive(session) {
  if (!session.messages.length) return;
  session.archive = await session.archives.save(session, session.archive);
  session.dirty = false;
}

async function trySaveArchive(session) {
  try { await saveArchive(session); }
  catch (error) {
    new Notice(`Chat archive not saved: ${error.message}` +
      (error instanceof StaleArchiveError ? " Use Sync Chat to Archives to save the chat to a new archive." : ""));
  }
}

async function compactSessionHistory(session, { signal } = {}) {
  const result = await compactConversation(session.models(), session.summary, session.history,
    { onUsage: usage => session.reportUsage(usage, false),
      onSensitiveContent: rules => session.requestSensitiveContentPermission(rules),
      onSensitiveContentAutoAction: event => session.reportSensitiveContentAutoAction(event),
      onContextEvent: event => session.fullContextEvents.push({ ...event, phase: "manual-compaction" }),
      ...(signal && { signal }) });
  if (signal?.aborted) throw signal.reason || abortError("Chat cancelled.");
  session.summary = result.summary;
  session.history = result.history;
  session.dirty = true;
}

// Sync: overwrite the linked archive. If it was moved, deleted or edited elsewhere, that file is left as it is and
// the chat is saved to a new archive, which it syncs to from then on.
async function saveSession(session) {
  if (!session.idle) return;
  await session.withBusy("Chat archive not saved", async () => {
    try {
      await saveArchive(session);
      new Notice("Chat archive saved.");
    } catch (error) {
      if (!(error instanceof StaleArchiveError) || !session.messages.length) throw error;
      session.archive = await session.archives.save(session, null);
      session.dirty = false;
      new Notice(`${error.message} The chat was saved to a new archive instead, ${session.archive.file.path}, and syncs to it from now on.`);
    }
  });
}

// Snapshot: a new archive file that is never updated again. The chat stays linked to its own archive and keeps
// its unsaved state.
async function saveSessionCopy(session) {
  if (!session.idle || !session.messages.length) return;
  await session.withBusy("Snapshot not saved", async () => {
    const snapshot = await session.archives.save(session, null);
    new Notice(`Snapshot saved to ${snapshot.file.path}.`);
  }, { persist: false });
}

async function exportSessionMarkdown(session) {
  if (!session.idle || !session.messages.length) return;
  await session.withBusy("Chat export failed", async () => {
    const includeToolCalls = session.plugin.settings.includeToolCallsInExport !== false;
    const file = await session.archives.exportMarkdown(session.messages, {
      includeToolCalls,
      transcript: session.transcript
    });
    new Notice(`Chat exported to ${file.path}`);
  }, { persist: false });
}

function restoreSessionArchive(session) {
  if (!session.idle) return;
  if (session.dirty) { new Notice("Save the conversation before restoring another archive."); return; }
  const files = session.archives.list();
  if (!files.length) { new Notice("No chat archives found."); return; }
  new ArchivePicker(session.plugin.app, files, async file => {
    if (!session.idle || session.dirty) return;
    await session.withBusy("Could not restore chat", async () => {
      const data = await session.archives.load(file);
      session.summary = data.summary;
      session.history = data.history;
      session.messages = data.messages;
      session.transcript = data.messages.map(m => ({ ...m }));
      session.requestTraces = new WeakMap();
      session.requestTraceEntries = [];
      session.reasoningTraces = new WeakMap();
      session.priorityTraces = new WeakMap();
      session.fullContextEvents = [];
      session.fullContextGap = data.messages.length > 0;
      session.fullContextPriorDecisions = [];
      session.archive = { file: data.file, content: data.content };
      session.dirty = false;
    });
  }).open();
}

module.exports = {
  saveArchive, trySaveArchive, compactSessionHistory,
  saveSession, saveSessionCopy, exportSessionMarkdown, restoreSessionArchive
};
