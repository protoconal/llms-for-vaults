<script>
  import { usesVault } from "../session/context-mode";

  let { queue, storageError, session } = $props();
  let queueCollapsed = $state(false);
  const queueFailedCount = $derived(queue.filter(job => job.status === "failed").length);
</script>

<section class={["queue", { collapsed: queueCollapsed }]} aria-label="Chat queue">
  <button type="button" class="queue-toggle" aria-expanded={!queueCollapsed} onclick={() => queueCollapsed = !queueCollapsed}>
    <span class="queue-caret" aria-hidden="true">{queueCollapsed ? "▸" : "▾"}</span>
    <strong>Message queue</strong>
    <span class="queue-count">{queue.length}{#if queueFailedCount} · <span class="queue-failed">{queueFailedCount} failed</span>{/if}</span>
  </button>
  {#if !queueCollapsed}
  {#each queue as job (job.id)}
    <div class="queue-item">
      <div class="queue-text">
        <div class="queue-head">
          <strong>{job.status}</strong>{#if job.skill}<span class="queue-skill">· {job.skill.name}</span>{/if}
          <span class="queue-note" title={job.activeNotePath || "No active note"}>- Active note: {job.activeNotePath || "None"}</span>
          <span class="queue-embeddings">· Vault embeddings: {usesVault(job.contextMode) ? "On" : "Off"}</span>
        </div>
        <div class="plain">{job.question}</div>
        {#if job.error}<div class="queue-error">{job.error}</div>{/if}
      </div>
      <div class="queue-actions">
        {#if job.status === "failed"}
          <button class="queue-icon retry" aria-label="Retry message" title="Retry" disabled={storageError} onclick={() => session.retryJob(job.id)}>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" />
            </svg>
          </button>
        {/if}
        {#if job.status !== "running"}
          <button class="queue-icon remove" aria-label="Remove message from queue" title="Remove" disabled={storageError} onclick={() => session.removeJob(job.id)}>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        {/if}
      </div>
    </div>
  {/each}
  {/if}
</section>

<style>
  .queue-toggle { display: flex; align-items: center; gap: 6px; width: 100%; height: auto; padding: 2px 0; border: 0;
    background: transparent; box-shadow: none; color: var(--text-normal); text-align: left; cursor: pointer;
    font-size: var(--llms-font-small, var(--font-ui-small)); }
  .queue-toggle:hover { color: var(--llms-text-accent); }
  .queue-caret { flex: none; color: var(--text-muted); width: 12px; text-align: center; }
  .queue-count { margin-left: auto; color: var(--text-muted); font-size: var(--llms-font-smaller, var(--font-ui-smaller)); }
  .queue-failed { color: var(--llms-text-error); font-weight: var(--font-semibold); }
  .queue-item { display: flex; align-items: flex-start; gap: 6px; margin-top: 6px; padding: 6px 8px; border-radius: 8px; background: var(--background-secondary); }
  .queue-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .queue-actions { display: flex; flex-direction: column; gap: 4px; margin-left: auto; flex: none; }
  .queue-icon { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; }
  .queue-icon.retry { --tone: var(--text-accent); }
  .queue-icon.remove { --tone: var(--color-red); }
  .queue-icon.retry, .queue-icon.remove { color: color-mix(in srgb, var(--tone) var(--llms-tone-strength), var(--text-normal)); background: color-mix(in srgb, var(--tone) 14%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tone) 45%, transparent); }
  .queue-icon.retry:hover:not(:disabled), .queue-icon.remove:hover:not(:disabled) { background: color-mix(in srgb, var(--tone) 24%, transparent); }
  .queue-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 6px; min-width: 0; }
  .queue-note { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-muted); }
  .queue-embeddings { color: var(--text-muted); }
  .queue-error { color: var(--llms-text-error); }
</style>
