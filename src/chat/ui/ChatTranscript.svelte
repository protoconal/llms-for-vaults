<script>
  import { MarkdownRenderer, setIcon } from "obsidian";
  import SentRequests from "./SentRequests.svelte";
  import { toolNoticeDetails, compactToolArgument } from "../session/tool-display";
  import { isPrivacyNotice } from "../session/notice-kind";
  import { renderGatedMarkdown } from "./remote-media";
  import { remoteMediaGate } from "./remote-media-review";

  const icon = name => node => {
    setIcon(node, name);
  };

  let {
    chatState,
    session,
    app,
    owner,
    streamingReasoning,
    streamingContent,
    toolActivityMode,
    privacyNoticeMode,
    branching,
    onBranch,
    scroller = $bindable()
  } = $props();

  let copied = $state(-1);

  // Assistant replies are Markdown; render them with Obsidian so links, code and lists match the vault theme.
  // Remote media in a reply stays a placeholder until the user reviews and approves loading it (see remote-media.js).
  const mediaGate = $derived(remoteMediaGate(session.plugin, session, app));
  // Reuse the same attachment function for unchanged text/gate so unrelated session.emit() updates (e.g. text size
  // or new messages) do not tear down and re-render existing Markdown replies or reset approved remote media.
  const markdownAttachments = new Map();
  function markdown(slot, text, gate) {
    const cached = markdownAttachments.get(slot);
    if (cached && cached.text === text && cached.gate === gate) return cached.fn;
    const fn = node => {
      let active = true;
      if (!MarkdownRenderer || !MarkdownRenderer.render) { node.textContent = text; return; }
      renderGatedMarkdown(node, text, (source, staging) => {
        if (!active) return Promise.resolve();
        return MarkdownRenderer.render(app, source, staging, "", owner);
      }, { ...gate, isCurrent: () => active }).catch(() => { if (active) node.textContent = text; });
      return () => { active = false; };
    };
    markdownAttachments.set(slot, { text, gate, fn });
    return fn;
  }
  $effect(() => {
    const length = chatState.transcript.length;
    for (const key of markdownAttachments.keys()) {
      if (key >= length) markdownAttachments.delete(key);
    }
  });

  async function copy(text, index) {
    try { await navigator.clipboard.writeText(text); copied = index; setTimeout(() => { if (copied === index) copied = -1; }, 1200); }
    catch (_) { /* clipboard unavailable */ }
  }

  // Obsidian styles a global .notice class (toast margins), so the transcript uses its own name.
  const cssRole = (role) => (role === "notice" ? "chat-notice" : role);

  function isToolCallNotice(message) {
    return message?.role === "notice" && typeof message.content === "string" && /^Tool\s+/.test(message.content);
  }

  function toolStatusLabel(status) {
    if (status === "success") return "Succeeded";
    if (status === "failed") return "Failed";
    if (status === "denied") return "Not run";
    if (status === "running") return "Running";
    return "Status unknown";
  }
</script>

<div class="transcript" bind:this={scroller} aria-live="polite">
  {#if !chatState.transcript.length}
    <div class="empty">
      <div class="empty-icon" aria-hidden="true" {@attach icon("message-circle")}></div>
      <p><strong>Ask about your vault</strong></p>
      <p class="muted">Answers use the context source selected below. Press Enter to send, Shift+Enter for a new line.</p>
    </div>
  {/if}
  {#each chatState.transcript as message, i (i)}
    {#if isToolCallNotice(message)}
      {#if toolActivityMode !== "hidden"}
        {const tool = $derived(toolNoticeDetails(message.content))}
        <details class="tool-activity" open={toolActivityMode === "visible"}>
          <summary>
            {#if tool.argument}<span class="tool-argument" title={tool.argument}>{compactToolArgument(tool.argument)}</span>{/if}
            <span>Tool call: {tool.name}</span>
            <span class="tool-status {message.toolStatus || 'unknown'}">{toolStatusLabel(message.toolStatus)}</span>
          </summary>
          <div class="tool-decision">
            {#if tool.argument}<div class="tool-input"><strong>Input:</strong> {tool.argument}</div>{/if}
            <div><strong>Approval:</strong> {tool.approval}</div>
            {#if tool.scope}<div><strong>Scope:</strong> {tool.scope}</div>{/if}
          </div>
        </details>
      {/if}
    {:else if isPrivacyNotice(message)}
      {#if privacyNoticeMode !== "hidden"}
        <details class="tool-activity privacy-notice" open={privacyNoticeMode === "visible"}>
          <summary>
            <span class="tool-argument" title={message.content}>{compactToolArgument(message.content)}</span>
            <span>Privacy notice</span>
          </summary>
          <div class="tool-decision">{message.content}</div>
        </details>
      {/if}
    {:else}
    <div class="row {cssRole(message.role)}">
      <div class="bubble {cssRole(message.role)}">
        {#if message.role === "assistant"}
          <div class="md" {@attach markdown(i, message.content, mediaGate)}></div>
        {:else}
          <div class="plain">{message.content}</div>
        {/if}
      </div>
      {#if message.role === "assistant"}
        <div class="row-actions">
          <button class="copy" onclick={() => copy(message.content, i)}>{copied === i ? "Copied" : "Copy"}</button>
          {#if message.turnId}
            <button class="copy" disabled={branching || chatState.busy || chatState.queue.length || chatState.loading || chatState.storageError}
              aria-label="Branch from this response" onclick={() => onBranch(message.turnId)}>Branch</button>
          {/if}
        </div>
        {#if message.reasoning}
          <details class="sent-payload">
            <summary>Reasoning</summary>
            <pre class="plain sent-message-body reasoning-body">{message.reasoning}</pre>
          </details>
        {/if}
        {#if message.sentRequests?.length}
          <SentRequests requests={message.sentRequests} />
        {/if}
        {#if message.priorityTrace}
          {const pt = $derived(message.priorityTrace)}
          <details class="sent-payload">
            <summary>Pins &amp; priorities ({new Set([...pt.pinnedPaths, ...pt.priorityPaths, ...pt.chatNotes.map(n => n.path)]).size})</summary>
            <div class="sent-message-body priority-trace-body">
              {#if pt.pinnedPaths.length}
                <div><strong>Pinned (turn):</strong> {pt.pinnedPaths.join(", ")}</div>
              {/if}
              {#if pt.priorityPaths.length}
                <div><strong>High priority (turn):</strong> {pt.priorityPaths.join(", ")}</div>
              {/if}
              {#if pt.chatNotes.length}
                <div><strong>Chat state at end:</strong> {pt.chatNotes.map(n => `${n.mode === "pin" ? "Pin" : "High"}: ${n.path}`).join(", ")}</div>
              {/if}
            </div>
          </details>
        {/if}
      {/if}
    </div>
    {/if}
  {/each}
  {#if chatState.busy}
    {#if streamingReasoning}
      <div class="row assistant">
        <details class="sent-payload" open>
          <summary>Reasoning…</summary>
          <pre class="plain sent-message-body reasoning-body">{streamingReasoning}</pre>
        </details>
      </div>
    {/if}
    {#if streamingContent}
      <div class="row assistant"><div class="bubble assistant"><div class="plain">{streamingContent}</div></div></div>
    {:else}
      <div class="row assistant"><div class="bubble assistant typing" aria-label="Thinking"><span></span><span></span><span></span></div></div>
    {/if}
  {/if}
  {#if chatState.toolActivity && toolActivityMode === "visible"}
    <div class="row chat-notice"><div class="bubble chat-notice">{chatState.toolActivity}</div></div>
  {:else if chatState.toolActivity && toolActivityMode === "collapsed"}
    <details class="tool-activity"><summary>Tool activity</summary><div>{chatState.toolActivity}</div></details>
  {/if}
</div>

<style>
  .tool-activity { align-self: stretch; box-sizing: border-box; color: var(--text-muted); font-size: var(--llms-font-small, var(--font-ui-small));
    border: 1px solid var(--background-modifier-border); border-radius: 8px; padding: 5px 8px; }
  .tool-activity summary { cursor: pointer; overflow-wrap: anywhere; }
  .tool-status { display: inline-block; margin-left: 6px; padding: 0 6px; border: 1px solid var(--background-modifier-border); border-radius: 999px; }
  .tool-status.success { color: var(--llms-text-success); }
  .tool-status.failed, .tool-status.denied { color: var(--llms-text-error); }
  .tool-argument { float: right; max-width: calc(100% - 8px); margin-left: 8px; color: var(--text-muted); }
  .tool-input { white-space: pre-wrap; }
  .tool-decision { padding: 4px 0 0 16px; overflow-wrap: anywhere; }

  .transcript { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding: 12px 4px;
    font-size: var(--llms-font-medium, var(--font-ui-medium)); }
  .empty { margin: auto; text-align: center; max-width: 260px; color: var(--text-muted); }
  .empty p { margin: 4px 0; }
  .empty-icon { display: inline-flex; justify-content: center; opacity: 0.7; }
  .empty-icon :global(svg) { width: calc(32px * var(--llms-panel-text-scale, 1)); height: calc(32px * var(--llms-panel-text-scale, 1)); }
  .row { display: flex; flex-direction: column; gap: 2px; max-width: 100%; }
  .row.user { align-items: flex-end; }
  .row.assistant, .row.error { align-items: flex-start; }
  .row.chat-notice { align-items: center; }
  .bubble { max-width: 94%; padding: 8px 12px; border-radius: 14px; line-height: 1.5; user-select: text; overflow-wrap: anywhere; }
  .bubble.user { background: var(--llms-accent-fill); color: var(--text-on-accent); border-bottom-right-radius: 4px; }
  .bubble.assistant { background: var(--background-secondary); border-bottom-left-radius: 4px; }
  .bubble.error { background: var(--llms-error-fill); color: var(--text-on-accent); border-bottom-left-radius: 4px; }
  .bubble.chat-notice { color: var(--text-muted); font-size: var(--llms-font-small, var(--font-ui-small)); }
  .tool-activity.privacy-notice { background: var(--background-secondary); }
  .bubble.chat-notice { background: var(--llms-surface-sunken); border-radius: 8px; padding: 4px 10px; }
  .md > :global(:first-child) { margin-top: 0; }
  .md > :global(:last-child) { margin-bottom: 0; }
  .md :global(pre) { overflow-x: auto; }
  .row-actions { display: flex; align-items: center; gap: 6px; }
  .copy { background: transparent; box-shadow: none; border: none; height: auto; padding: 0 6px; font-size: var(--llms-font-smaller, var(--font-ui-smaller)); color: var(--text-muted); cursor: pointer; opacity: 0; transition: opacity 0.15s; }
  .row:hover .copy, .copy:focus-visible { opacity: 1; }
  :global(.chat .sent-message-body).reasoning-body { max-height: 8em; }
  .priority-trace-body { display: flex; flex-direction: column; gap: 3px; white-space: normal; overflow-wrap: anywhere; }
  .typing { display: flex; gap: 4px; padding: 12px 14px; }
  .typing span { width: 6px; height: 6px; border-radius: 50%; background: var(--text-muted); animation: bounce 1.2s infinite ease-in-out; }
  .typing span:nth-child(2) { animation-delay: 0.15s; }
  .typing span:nth-child(3) { animation-delay: 0.3s; }

  @keyframes bounce { 0%, 80%, 100% { transform: translateY(0); opacity: 0.4; } 40% { transform: translateY(-4px); opacity: 1; } }
</style>
