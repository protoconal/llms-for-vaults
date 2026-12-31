<script>
  import NotePicker from "./NotePicker.svelte";
  import { isArchivePath } from "../../vault/archive-path";
  import { usesVault } from "../session/context-mode";

  let {
    app,
    session,
    notePriorities,
    contextMode,
    listId,
    open = $bindable(false),
    messagePriorities = $bindable([])
  } = $props();

  let priorityDraftNote = $state("");
  let priorityDraftMode = $state("high");
  let priorityDraftScope = $state("message");
  let indexedFiles = $state(null);

  const availableVaultNotes = $derived.by(() => {
    const files = app?.vault?.getMarkdownFiles?.() || [];
    return files.map(file => file.path).filter(path => path && !isArchivePath(path)).sort((a, b) => a.localeCompare(b));
  });
  const totalPriorityCount = $derived(notePriorities.length + messagePriorities.length);
  const vaultEmbeddingsDisabled = $derived(!usesVault(contextMode));
  const unindexedPriorityPaths = $derived.by(() => {
    if (!indexedFiles) return [];
    const paths = new Set([
      ...notePriorities.map(item => item.path),
      ...messagePriorities.map(item => item.path)
    ]);
    return [...paths].filter(path => !indexedFiles.has(path));
  });
  const unindexedDraft = $derived(Boolean(priorityDraftNote && indexedFiles && !indexedFiles.has(priorityDraftNote)));
  const unindexedSet = $derived(new Set(unindexedPriorityPaths));
  $effect(() => {
    if (!open && !totalPriorityCount) return;
    let active = true;
    const loader = session.plugin?.loadIndexState?.();
    if (loader && typeof loader.then === "function") {
      loader.then(indexState => {
        if (!active) return;
        indexedFiles = indexState?.files ? new Set(Object.keys(indexState.files)) : new Set();
      }).catch(() => { /* ignore index state read errors */ });
    } else if (session.plugin?.indexState?.files) {
      indexedFiles = new Set(Object.keys(session.plugin.indexState.files));
    }
    return () => { active = false; };
  });
  const editingExistingPriority = $derived(
    Boolean(priorityDraftNote) && (
      notePriorities.some(item => item.path === priorityDraftNote) ||
      messagePriorities.some(item => item.path === priorityDraftNote)
    )
  );
  function editPriorityChip(item, scope) {
    priorityDraftNote = item.path;
    priorityDraftMode = item.mode;
    priorityDraftScope = scope;
    open = true;
  }
  function addPrioritySelection(path = priorityDraftNote) {
    if (!path) return;
    if (priorityDraftScope === "chat") {
      removeMessagePriority(path);
      session.setNotePriority(path, priorityDraftMode);
    } else {
      if (notePriorities.some(item => item.path === path)) session.setNotePriority(path, "normal");
      messagePriorities = [...messagePriorities.filter(item => item.path !== path), { path, mode: priorityDraftMode }];
    }
    priorityDraftNote = "";
  }
  function removeMessagePriority(path) {
    messagePriorities = messagePriorities.filter(item => item.path !== path);
  }
</script>

{#if messagePriorities.length || notePriorities.length}
  <div class="priority-chips" aria-label="Prioritized and pinned notes">
    {#each notePriorities as item (`chat:${item.path}`)}
      <span class={["priority-chip", "chat", { pin: item.mode === "pin", unindexed: unindexedSet.has(item.path) }]}>
        <button type="button" class="priority-chip-edit"
          title="Click to edit {item.mode === 'pin' ? 'pinned' : 'high-priority'} chat note: {item.path}{unindexedSet.has(item.path) ? ' (not indexed)' : ''}"
          onclick={() => editPriorityChip(item, "chat")}>
          <span class="priority-badge">{item.mode === "pin" ? "Pin" : "High"}</span>
          <span class={["priority-path", { long: item.path.length > 10 }]}><span class="priority-path-text">{item.path}</span></span>
          <span class="priority-scope">chat</span>
        </button>
        <button type="button" class="priority-remove" aria-label="Remove chat priority for {item.path}" onclick={() => session.setNotePriority(item.path, "normal")}>×</button>
      </span>
    {/each}
    {#each messagePriorities as item (`msg:${item.path}`)}
      <span class={["priority-chip", { pin: item.mode === "pin", unindexed: unindexedSet.has(item.path) }]}>
        <button type="button" class="priority-chip-edit"
          title="Click to edit {item.mode === 'pin' ? 'pinned' : 'high-priority'} message note: {item.path}{unindexedSet.has(item.path) ? ' (not indexed)' : ''}"
          onclick={() => editPriorityChip(item, "message")}>
          <span class="priority-badge">{item.mode === "pin" ? "Pin" : "High"}</span>
          <span class={["priority-path", { long: item.path.length > 10 }]}><span class="priority-path-text">{item.path}</span></span>
        </button>
        <button type="button" class="priority-remove" aria-label="Remove message priority for {item.path}" onclick={() => removeMessagePriority(item.path)}>×</button>
      </span>
    {/each}
  </div>
  {#if !open && (vaultEmbeddingsDisabled || unindexedPriorityPaths.length)}
    <div class="priority-warning" role="status">
      {#if vaultEmbeddingsDisabled}
        Vault embeddings are off — pins and priorities won't apply until enabled.
      {:else}
        Not indexed: {unindexedPriorityPaths.join(", ")}.
      {/if}
    </div>
  {/if}
{/if}
{#if open}
  <div class="priority-panel" aria-label="Prioritize or pin notes">
    <div class="priority-panel-header">
      <div class="priority-panel-heading">
        <strong>Prioritize or pin notes</strong>
        <span class="priority-panel-sub">Uses adjusted embeddings search automatically.</span>
      </div>
      <button type="button" class="priority-close" aria-label="Close note priority panel" onclick={() => open = false}>×</button>
    </div>
    <NotePicker notes={availableVaultNotes} activeNotePath={app?.workspace?.getActiveFile?.()?.path || ""}
      selected={priorityDraftNote} {listId} onselect={path => { priorityDraftNote = path; }} />
    {#if vaultEmbeddingsDisabled}
      <div class="priority-warning" role="status">
        Vault embeddings are off for this message — pins and priorities won't apply until you enable Vault embeddings.
      </div>
    {/if}
    {#if unindexedDraft}
      <div class="priority-warning" role="status">
        Selected note is not yet indexed in embeddings.
      </div>
    {:else if unindexedPriorityPaths.length}
      <div class="priority-warning" role="status">
        Not yet indexed: {unindexedPriorityPaths.join(", ")}. Index these notes for pins/priorities to take effect.
      </div>
    {/if}
    <div class="priority-controls">
      <select aria-label="Priority level" bind:value={priorityDraftMode}>
        <option value="high">High priority (boost)</option>
        <option value="pin">Pin (include excerpt)</option>
      </select>
      <select aria-label="Priority scope" bind:value={priorityDraftScope}>
        <option value="message">This message</option>
        <option value="chat">This chat</option>
      </select>
      <button type="button" class="priority-add" disabled={!priorityDraftNote} onclick={() => addPrioritySelection()}>{editingExistingPriority ? "Update" : "Add"}</button>
      {#if notePriorities.length}
        <button type="button" class="priority-clear" onclick={() => session.clearNotePriorities()}>Clear chat</button>
      {/if}
    </div>
  </div>
{/if}

<style>
  .priority-chips { flex: none; display: flex; flex-wrap: wrap; align-items: center; align-content: flex-start; gap: 6px;
    padding: 6px; border-radius: 8px; background: var(--background-secondary);
    max-height: 96px; overflow-y: auto; font-size: var(--llms-font-smaller, var(--font-ui-smaller)); }
  .priority-chip { display: inline-flex; flex-direction: row; align-items: center; align-self: flex-start; gap: 2px; height: 24px;
    max-width: 100%; padding: 0 4px 0 3px; border-radius: 999px; border: 1px solid var(--background-modifier-border);
    background: var(--background-primary); box-shadow: var(--shadow-s); line-height: 1.2; box-sizing: border-box; }
  .priority-chip.chat { border-color: color-mix(in srgb, var(--interactive-accent) 60%, var(--background-modifier-border)); }
  .priority-chip.unindexed { border-color: color-mix(in srgb, var(--color-orange) 70%, var(--background-modifier-border)); }
  .priority-warning { flex: none; padding: 4px 8px; border-radius: 6px; font-size: var(--llms-font-smaller, var(--font-ui-smaller));
    color: var(--llms-text-warning); background: color-mix(in srgb, var(--color-orange) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-orange) 38%, transparent); overflow-wrap: anywhere; }
  .priority-chip-edit { display: inline-flex; flex-direction: row; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; height: 20px;
    padding: 0 4px; border: 0; border-radius: 999px; background: transparent; box-shadow: none; color: inherit; font-size: inherit;
    line-height: inherit; cursor: pointer; }
  .priority-chip-edit:hover { background: var(--background-modifier-hover); }
  .priority-badge { flex: none; padding: 1px 6px; border-radius: 999px; font-size: 0.88em; font-weight: var(--font-semibold);
    background: color-mix(in srgb, var(--interactive-accent) 16%, transparent); color: var(--llms-text-accent); }
  .priority-chip.pin .priority-badge { background: color-mix(in srgb, var(--color-green) 16%, transparent); color: var(--llms-text-success); }
  .priority-path { flex: 0 1 auto; max-width: 10ch; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-normal); }
  .priority-path-text { display: inline-block; white-space: nowrap; }
  .priority-chip:hover .priority-path.long,
  .priority-chip:focus-within .priority-path.long { text-overflow: clip; }
  .priority-chip:hover .priority-path.long .priority-path-text,
  .priority-chip:focus-within .priority-path.long .priority-path-text { animation: priority-marquee 5s linear infinite alternate; }
  .priority-scope { flex: none; color: var(--text-muted); font-size: 0.88em; }
  .priority-remove { flex: none; width: auto; height: 18px; min-width: 18px; padding: 0 4px; border: 0; border-radius: 999px;
    background: transparent; box-shadow: none; color: var(--text-muted); line-height: 1; cursor: pointer; }
  .priority-remove:hover { background: var(--background-modifier-hover); color: var(--text-normal); }
  .priority-panel { flex: none; display: flex; flex-direction: column; gap: 8px; padding: 10px; border-radius: 8px;
    border: 1px solid var(--background-modifier-border); background: var(--background-secondary); font-size: var(--llms-font-smaller, var(--font-ui-smaller)); }
  .priority-panel-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
  .priority-panel-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .priority-panel-heading strong { font-size: var(--llms-font-small, var(--font-ui-small)); color: var(--text-normal); }
  .priority-panel-sub { color: var(--text-muted); font-size: var(--llms-font-smaller, var(--font-ui-smaller)); }
  .priority-close { flex: none; width: auto; height: 22px; min-width: 22px; padding: 0 6px; border: 0; border-radius: 6px;
    background: transparent; box-shadow: none; color: var(--text-muted); line-height: 1; cursor: pointer; }
  .priority-close:hover { background: var(--background-modifier-hover); color: var(--text-normal); }
  .priority-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .priority-controls select { flex: 1 1 110px; min-width: 0; height: 28px; padding: 0 24px 0 8px; border-radius: 6px;
    font-size: var(--llms-font-smaller, var(--font-ui-smaller)); }
  .priority-controls button { flex: none; height: 28px; padding: 0 10px; border-radius: 6px;
    font-size: var(--llms-font-smaller, var(--font-ui-smaller)); }
  .priority-add { background: var(--llms-accent-fill); color: var(--text-on-accent); }
  .priority-add:disabled { opacity: 0.45; }
  .priority-clear { background: transparent; box-shadow: none; color: var(--text-muted); }
  .priority-clear:hover { background: var(--background-modifier-hover); color: var(--llms-text-error); }

  @keyframes priority-marquee {
    0%, 15% { transform: translateX(0); }
    85%, 100% { transform: translateX(calc(10ch - 100%)); }
  }
</style>
