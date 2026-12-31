const { ItemView } = require("obsidian");
const { renderSensitiveMatches } = require("../settings/sensitive-matches-view");
const { t } = require("../shared/i18n");

const JOBS_VIEW_TYPE = "llms-jobs";

const STATUS_ORDER = ["running", "saving", "queued", "completed", "failed", "skipped", "not started"];
const FINISHED = new Set(["completed", "failed", "skipped", "not started"]);

class IndexJobs {
  constructor() {
    this.items = [];
    this.destination = null;
    this.listeners = new Set();
    this.views = 0;
    this.pendingApprovals = [];
    this.counts = {};
    this.queue = null;
    this.priority = new Set();
  }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(job = null) { for (const listener of this.listeners) listener(job); }
  begin(files, destination = null, forcedFiles = []) {
    this.destination = destination;
    this.queue = new Map();
    this.priority.clear();
    this.items = [];
    this.counts = {};
    for (const file of files) this.add(file);
    for (const file of forcedFiles) this.add(file, true);
    this.emit();
    return this.items;
  }
  add(file, forced = false) {
    let job = this.queue.get(file.path);
    if (!job) {
      job = { file, path: file.path, status: "queued", error: "", prioritized: false, forced: false };
      this.queue.set(job.path, job);
      this.items.push(job);
      this.counts.queued = (this.counts.queued || 0) + 1;
    }
    if (forced) {
      job.file = file;
      job.forced = job.prioritized = true;
      this.priority.add(job.path);
    }
    return job;
  }
  canPrioritize(path) {
    return !!this.queue?.has(path) && !this.priority.has(path);
  }
  prioritize(path) {
    if (!this.canPrioritize(path)) return false;
    const job = this.queue.get(path);
    job.prioritized = true;
    this.priority.add(path);
    this.emit(job);
    return true;
  }
  force(file) {
    if (!this.queue) return false;
    const exists = this.queue.has(file.path);
    const job = this.add(file, true);
    this.emit(exists ? job : null);
    return true;
  }
  next() {
    const { value: path, done } = this.priority.size ? this.priority.values().next() : this.queue.keys().next();
    if (done) return null;
    const job = this.queue.get(path);
    this.priority.delete(path);
    this.queue.delete(path);
    return job;
  }
  end() {
    this.queue = null;
    this.priority.clear();
  }
  latestJob(path) {
    for (let i = this.items.length - 1; i >= 0; i--) {
      if (this.items[i].path === path) return this.items[i];
    }
    return null;
  }
  update(job, status, error = "") {
    if (job.status !== status) {
      this.counts[job.status] = Math.max(0, (this.counts[job.status] || 0) - 1);
      this.counts[status] = (this.counts[status] || 0) + 1;
    }
    job.status = status;
    job.error = error;
    this.emit(job);
  }
  // Totals for the panel header; `done` counts jobs that will not change again in this run.
  progress() {
    const total = this.items.length;
    const done = [...FINISHED].reduce((sum, status) => sum + (this.counts[status] || 0), 0);
    return { total, done, counts: this.counts };
  }
  requestApproval(details) {
    if (!this.views) return Promise.resolve(false);
    return new Promise(resolve => {
      this.pendingApprovals.push({ ...details, resolve });
      this.emit();
    });
  }
  decideApproval(pending, approved) {
    const index = this.pendingApprovals.indexOf(pending);
    if (index < 0) return;
    this.pendingApprovals.splice(index, 1);
    this.emit();
    pending.resolve(approved === true);
  }
  cancelApprovals() {
    for (const pending of [...this.pendingApprovals]) this.decideApproval(pending, false);
  }
}

function statusClass(status) {
  return `is-${String(status).replace(/\s+/g, "-")}`;
}

function splitPath(path) {
  const index = path.lastIndexOf("/");
  return index < 0 ? { folder: "", name: path } : { folder: path.slice(0, index + 1), name: path.slice(index + 1) };
}

class JobsView extends ItemView {
  constructor(leaf, jobs) {
    super(leaf);
    this.jobs = jobs;
  }
  getViewType() { return JOBS_VIEW_TYPE; }
  getDisplayText() { return "LLM indexing jobs"; }
  getIcon() { return "list-todo"; }
  setTextSize(size) { this.contentEl.style.setProperty("--llms-panel-text-scale", String(size / 100)); }
  async onOpen() {
    this.jobs.views++;
    this.unsubscribe = this.jobs.subscribe(job => job ? this.renderJob(job) : this.render());
    this.render();
  }
  async onClose() {
    if (this.unsubscribe) this.unsubscribe();
    this.jobs.views = Math.max(0, this.jobs.views - 1);
    if (!this.jobs.views) this.jobs.cancelApprovals();
  }
  render() {
    const el = this.contentEl;
    el.empty();
    this.rows = new Map();
    const root = el.createEl("div", { cls: "llms-jobs" });
    // Same page header as the Chat sessions view.
    const page = root.createEl("header", { cls: "llms-jobs-page-head" });
    page.createEl("div", { cls: "llms-jobs-eyebrow", text: "YOUR WORKSPACE" });
    page.createEl("h2", { text: "Embedding jobs" });
    page.createEl("p", { text: "Track indexing progress and approve content before it is embedded." });
    // The summary card only appears when there is a destination or progress to show.
    const head = this.jobs.destination || this.jobs.items.length ? root.createEl("div", { cls: "llms-jobs-head" }) : null;
    if (this.jobs.destination) head.createEl("div", { text: `Destination: ${this.jobs.destination}`, cls: "llms-jobs-destination" });
    if (this.jobs.items.length) {
      const line = head.createEl("div", { cls: "llms-jobs-progress-line" });
      this.progressText = line.createEl("span", { text: "", cls: "llms-jobs-progress-text" });
      this.progressPercent = line.createEl("span", { text: "", cls: "llms-jobs-percent" });
      const track = head.createEl("div", { cls: "llms-jobs-track", attr: { role: "progressbar", "aria-label": "Embedding progress", "aria-valuemin": "0" } });
      this.progressTrack = track;
      this.progressBar = track.createEl("div", { cls: "llms-jobs-bar" });
      this.summary = head.createEl("div", { cls: "llms-jobs-summary", attr: { "aria-live": "polite" } });
      this.renderSummary();
    }
    for (const pending of this.jobs.pendingApprovals) {
      const section = root.createEl("section", { cls: "llms-jobs-approval", attr: { role: "group", "aria-label": "Personal information approval" } });
      section.createEl("strong", { text: "Approve sending potential personal information?" });
      const source = pending.source.type === "file" ? `File: ${pending.source.path}` : "Search query";
      section.createEl("p", { text: `${source} · Embedding provider: ${pending.destination}` });
      renderSensitiveMatches(section, pending.rules);
      const actions = section.createEl("div", { cls: "llms-jobs-actions" });
      actions.createEl("button", { text: "Approve once", cls: "llms-jobs-warn" })
        .addEventListener("click", () => this.jobs.decideApproval(pending, true));
      actions.createEl("button", { text: pending.source.type === "file" ? "Skip file" : "Block query", cls: "llms-jobs-deny" })
        .addEventListener("click", () => this.jobs.decideApproval(pending, false));
    }
    if (!this.jobs.items.length) {
      root.createEl("p", { text: "No embedding jobs in the current run.", cls: "llms-jobs-empty" });
    } else {
      const list = root.createEl("ul", { cls: "llms-jobs-list" });
      for (const job of this.jobs.items) {
        const item = list.createEl("li", { cls: `llms-job ${statusClass(job.status)}` });
        const line = item.createEl("div", { cls: "llms-job-line" });
        const badge = line.createEl("span", { text: job.status, cls: "llms-job-badge" });
        const { folder, name } = splitPath(job.path);
        const path = line.createEl("span", { cls: "llms-job-path", title: job.path });
        if (folder) path.createEl("span", { text: folder, cls: "llms-job-folder" });
        path.createEl("span", { text: name, cls: "llms-job-name" });
        const priority = line.createEl("button", { cls: "llms-job-priority", attr: { type: "button" } });
        priority.addEventListener("click", () => this.jobs.prioritize(job.path));
        const error = item.createEl("div", { text: job.error, cls: "llms-job-error" });
        const row = { item, badge, error, priority };
        this.rows.set(job, row);
        this.renderPriority(job, row);
      }
    }
    root.createEl("p", { text: "Saving means embeddings are ready but waiting for the next disk write. Completed notes are stored. Unfinished notes are checked again on the next run.", cls: "llms-jobs-help" });
  }
  renderSummary() {
    const { total, done, counts } = this.jobs.progress();
    const percent = total ? Math.round(done / total * 100) : 0;
    this.progressText.setText(`${done} of ${total} notes processed`);
    this.progressPercent.setText(`${percent}%`);
    this.progressTrack.setAttr("data-state", done < total ? "active" : counts.failed > 0 ? "failed" : "complete");
    this.progressTrack.setAttr("aria-valuemax", String(total));
    this.progressTrack.setAttr("aria-valuenow", String(done));
    this.progressBar.style.width = `${percent}%`;
    this.summary.empty();
    for (const status of STATUS_ORDER) {
      if (counts[status] > 0) this.summary.createEl("span", { text: `${counts[status]} ${status}`, cls: `llms-jobs-chip ${statusClass(status)}` });
    }
  }
  renderPriority(job, { priority }) {
    priority.hidden = job.status !== "queued";
    priority.disabled = job.prioritized;
    priority.setText(job.prioritized ? t("jobs.prioritySet") : t("jobs.prioritize"));
    priority.setAttr("aria-label", job.prioritized
      ? t("jobs.prioritySetFile", { path: job.path })
      : t("jobs.prioritizeFile", { path: job.path }));
  }
  renderJob(job) {
    const row = this.rows.get(job);
    if (!row) return;
    row.badge.setText(job.status);
    row.item.className = `llms-job ${statusClass(job.status)}`;
    row.error.setText(job.error);
    this.renderPriority(job, row);
    this.renderSummary();
  }
}

module.exports = { JOBS_VIEW_TYPE, IndexJobs, JobsView };
