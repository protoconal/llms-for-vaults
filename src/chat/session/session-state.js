const { TOOL_POLICY_VALUES } = require("../../policy/policy-values");

function emptyUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, reportedCost: null, requests: 0,
    contextEstimate: 0, contextLimit: null, lastPromptTokens: null };
}

function serializeSessionState(session) {
  return {
    queue: session.queue, history: session.history, messages: session.messages, transcript: session.transcript,
    summary: session.summary, dirty: session.dirty, usage: session.usage,
    ...session.noteDefaults.toJSON(),
    sessionToolPolicies: Object.fromEntries(session.sessionToolPolicies),
    notePriorities: Object.fromEntries(session.notePriorities),
    archive: session.archive ? { path: session.archive.file.path, content: session.archive.content } : null
  };
}

function buildBranchState(session, turnId = null) {
  if (!session.idle || session.processing) {
    throw new Error("Finish or remove queued work before branching.");
  }
  if (!session.messages.length || session.messages.at(-1).role !== "assistant") {
    throw new Error("There is no completed conversation to branch.");
  }
  let end = session.messages.length - 1;
  if (turnId !== null) {
    const matches = session.messages.flatMap((message, index) =>
      message.role === "assistant" && message.turnId === turnId ? [index] : []);
    if (typeof turnId !== "string" || !turnId || matches.length !== 1) {
      throw new Error("The selected completed turn could not be found.");
    }
    end = matches[0];
  }
  const messages = session.messages.slice(0, end + 1).map(message => ({ ...message }));
  const selected = messages.at(-1);
  let transcript;
  if (typeof selected.turnId === "string" && selected.turnId) {
    const matches = session.transcript.flatMap((message, index) =>
      message.role === "assistant" && message.turnId === selected.turnId ? [index] : []);
    if (matches.length !== 1 || session.transcript[matches[0]].content !== selected.content) {
      throw new Error("The selected turn does not match the chat transcript.");
    }
    transcript = session.transcript.slice(0, matches[0] + 1).map(message => ({ ...message }));
  } else {
    transcript = messages.map(message => ({ ...message }));
  }
  return {
    queue: [], messages, transcript,
    history: messages.map(({ role, content }) => ({ role, content })),
    summary: "", dirty: true, archive: null
  };
}

// Applies a loaded snapshot to `session`. Returns true when interrupted jobs or tool notices were updated.
function restoreSessionState(session, state) {
  session.queue = state.queue;
  session.history = state.history;
  session.messages = state.messages;
  session.transcript = state.transcript;
  session.fullContextGap = state.messages.length > 0 || state.queue.length > 0;
  session.summary = state.summary;
  if (state.usage && typeof state.usage === "object") {
    session.usage = {
      promptTokens: Number.isSafeInteger(state.usage.promptTokens) ? state.usage.promptTokens : 0,
      completionTokens: Number.isSafeInteger(state.usage.completionTokens) ? state.usage.completionTokens : 0,
      totalTokens: Number.isSafeInteger(state.usage.totalTokens) ? state.usage.totalTokens : 0,
      reportedCost: typeof state.usage.reportedCost === "number" && Number.isFinite(state.usage.reportedCost) ? state.usage.reportedCost : null,
      requests: Number.isSafeInteger(state.usage.requests) ? state.usage.requests : 0,
      contextEstimate: Number.isSafeInteger(state.usage.contextEstimate) ? state.usage.contextEstimate : 0,
      contextLimit: Number.isSafeInteger(state.usage.contextLimit) ? state.usage.contextLimit : null,
      lastPromptTokens: Number.isSafeInteger(state.usage.lastPromptTokens) && state.usage.lastPromptTokens >= 0
        ? state.usage.lastPromptTokens : null
    };
  }
  session.dirty = !!state.dirty;
  session.noteDefaults.restore(state.notePiiActions, state.noteAllowStamps);
  if (state.sessionToolPolicies && typeof state.sessionToolPolicies === "object") {
    for (const [toolName, policy] of Object.entries(state.sessionToolPolicies)) {
      if (TOOL_POLICY_VALUES.includes(policy)) session.sessionToolPolicies.set(toolName, policy);
    }
  }
  if (state.notePriorities && typeof state.notePriorities === "object") {
    for (const [path, mode] of Object.entries(state.notePriorities)) {
      if (mode === "high" || mode === "pin") session.notePriorities.set(path, mode);
    }
  }
  if (state.archive) {
    const file = session.plugin.app.vault.getAbstractFileByPath(state.archive.path);
    if (file) session.archive = { file, content: state.archive.content };
    else session.dirty = true;
  }
  let interrupted = false;
  for (const notice of session.transcript) {
    if (notice.toolStatus === "running") {
      notice.toolStatus = "unknown";
      interrupted = true;
    }
  }
  for (const job of session.queue) {
    if (job.status === "running") {
      job.status = "failed";
      job.error = job.pendingResult
        ? "Interrupted while saving or indexing the response. Retry to finish without regenerating it."
        : "Interrupted while running. The provider may have processed this request; retry only if you accept a possible duplicate.";
      interrupted = true;
    }
  }
  return interrupted;
}

module.exports = { emptyUsage, serializeSessionState, buildBranchState, restoreSessionState };
