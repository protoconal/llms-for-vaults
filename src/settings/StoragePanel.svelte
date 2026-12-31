<script>
  import { formatBytes } from "./format.js";
  import { t } from "../shared/i18n.js";

  let { load, reset } = $props();
  let confirming = $state(false);
  let stats = $state(null);
  let error = $state("");
  let loading = $state(false);

  async function refresh() {
    loading = true;
    error = "";
    try { stats = await load(); }
    catch (e) { stats = null; error = e.message; }
    finally { loading = false; }
  }
  async function doReset() {
    if (!confirming) { confirming = true; return; }
    confirming = false;
    try { await reset(); } catch (e) { error = e.message; return; }
    await refresh();
  }
  refresh();
</script>

<div class="llms-storage">
  <h3>{t("settings.storagePanel.heading")}</h3>
  <button onclick={refresh} disabled={loading}>{loading ? t("settings.storagePanel.loading") : t("settings.storagePanel.refresh")}</button>
  {#if error}
    <p class="llms-error">{error}</p>
    <button onclick={doReset}>{confirming ? t("settings.storagePanel.confirmReset") : t("settings.storagePanel.resetCollection")}</button>
  {:else if stats}
    <table>
      <tbody>
        <tr><th>{t("settings.storagePanel.store")}</th><td>{stats.store}</td></tr>
        <tr><th>{t("settings.storagePanel.indexedNotes")}</th><td>{stats.notes}</td></tr>
        <tr><th>{t("settings.storagePanel.chunks")}</th><td>{stats.chunks}</td></tr>
        {#if stats.textBytes !== null}
          <tr><th>{t("settings.storagePanel.chunkText")}</th><td>{formatBytes(stats.textBytes)}</td></tr>
        {/if}
        {#if stats.fileBytes !== null}
          <tr><th>{t("settings.storagePanel.databaseFile")}</th><td>{formatBytes(stats.fileBytes)}</td></tr>
        {:else}
          <tr><th>{t("settings.storagePanel.databaseFile")}</th><td>{t("settings.storagePanel.fileSizeUnavailable")}</td></tr>
        {/if}
      </tbody>
    </table>
    {#if stats.embedding}
      <p>{t("settings.storagePanel.embeddingRecorded", { provider: stats.embedding.provider, model: stats.embedding.model, dimensions: stats.embedding.dimensions })}<br />{stats.embedding.url}</p>
      {#if !stats.embedding.matches}
        <p class="llms-error">{t("settings.storagePanel.embeddingMismatch")}</p>
      {/if}
    {/if}
    {#if stats.canReset}
      <button onclick={doReset}>{confirming ? t("settings.storagePanel.confirmReset") : t("settings.storagePanel.resetCollection")}</button>
    {/if}
  {/if}
</div>
