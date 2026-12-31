const obsidian = require("obsidian");
const { Modal, Setting } = obsidian;
const { CREDENTIAL_SOURCES, secureStorageAvailable } = require("./secrets");
const { t } = require("../shared/i18n");

const GLOBAL_ORDER = "global";

function sourceLabel(source) {
  if (source === "vault") return t("settings.credentials.source.vault");
  if (source === "obsidian") return t("settings.credentials.source.obsidian");
  return t("settings.credentials.source.environment");
}

function permutations(items) {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));
}

function orderLabel(order) {
  return order.map(sourceLabel).join(" → ");
}

// A dropdown of every ranking of the credential sources. With `allowGlobal`, the first option defers to the global order.
function addOrderDropdown(setting, { value, allowGlobal, onChange }) {
  let control = null;
  setting.addDropdown(dropdown => {
    control = dropdown;
    if (allowGlobal) dropdown.addOption(GLOBAL_ORDER, t("settings.credentials.useGlobalOrder"));
    for (const order of permutations([...CREDENTIAL_SOURCES])) dropdown.addOption(order.join(","), orderLabel(order));
    dropdown.setValue(Array.isArray(value) ? value.join(",") : GLOBAL_ORDER)
      .onChange(selected => onChange(selected === GLOBAL_ORDER ? null : selected.split(",")));
  });
  return control;
}

function describeCandidate(candidate) {
  if (!candidate.source) return t("settings.credentials.inUseNone");
  return candidate.detail
    ? t("settings.credentials.inUseDetail", { source: sourceLabel(candidate.source), detail: candidate.detail })
    : t("settings.credentials.inUse", { source: sourceLabel(candidate.source) });
}

class ObsidianSecretModal extends Modal {
  constructor(app, target, onUpdate) {
    super(app);
    this.target = target;
    this.onUpdate = onUpdate;
  }
  onOpen() {
    const { contentEl, target } = this;
    this.titleEl.setText(t("settings.credentials.obsidianName"));
    const secretSetting = new Setting(contentEl)
      .setName(t("settings.credentials.obsidianName"))
      .setDesc(t("settings.credentials.obsidianDesc"));
    let component = null;
    const onSecretChange = value => {
      target.secretName = value || "";
      return this.onUpdate();
    };
    if (typeof obsidian.SecretComponent === "function") {
      const create = controlEl => {
        component = new obsidian.SecretComponent(this.app, controlEl).setValue(target.secretName || "").onChange(onSecretChange);
        return component;
      };
      if (typeof secretSetting.addComponent === "function") secretSetting.addComponent(create);
      else create(secretSetting.controlEl);
    } else {
      secretSetting.addText(text => text.setValue(target.secretName || "").onChange(value => onSecretChange(value.trim())));
    }
    for (const id of target.matches()) {
      new Setting(contentEl).setName(t("settings.credentials.detectedName", { name: id }))
        .setDesc(t("settings.credentials.detectedDesc"))
        .addButton(button => button.setButtonText(t("settings.credentials.useDetected")).onClick(() => {
          component?.setValue(id);
          return onSecretChange(id);
        }));
    }
    new Setting(contentEl).addButton(button => button.setButtonText(t("settings.credentials.done")).setCta().onClick(() => this.close()));
  }
  onClose() { this.contentEl.empty(); }
}

class VaultKeyModal extends Modal {
  constructor(app, target, vaultState, onUpdate) {
    super(app);
    this.target = target;
    this.vaultState = vaultState;
    this.onUpdate = onUpdate;
  }
  onOpen() {
    const { contentEl, target, vaultState } = this;
    this.titleEl.setText(t("settings.credentials.vaultName"));
    const vaultDesc = vaultState === "locked" ? t("settings.credentials.vaultLockedDesc")
      : vaultState === "unlocked" ? t("settings.credentials.vaultEncryptedDesc") : t("settings.credentials.vaultDesc");
    new Setting(contentEl).setName(t("settings.credentials.vaultName")).setDesc(vaultDesc)
      .addText(text => {
        text.inputEl.type = "password";
        text.setValue(target.vaultValue || "").onChange(value => { target.vaultValue = value.trim(); return this.onUpdate(); });
        // While locked the field is empty; editing it would replace the encrypted key.
        if (vaultState === "locked") text.setDisabled(true);
      });
    new Setting(contentEl).addButton(button => button.setButtonText(t("settings.credentials.done")).setCta().onClick(() => this.close()));
  }
  onClose() { this.contentEl.empty(); }
}

// Shared draggable 3-column priority row (left → right: green → yellow → red).
function draggableOrderRow(el, { columns, getOrder, onReorder }) {
  const row = el.createDiv({ cls: "llms-credential-sources" });
  const note = el.createDiv({ cls: "llms-credential-priority-note", text: t("settings.credentials.dragPriorityNote") });
  let draggedSource = null;

  const makeColumn = (source, title, hasButton) => {
    const col = row.createDiv({ cls: "llms-credential-source", attr: { "data-source": source } });
    const header = col.createDiv({ cls: "llms-credential-source-header" });
    header.createSpan({ cls: "llms-credential-source-title", text: title });
    header.createSpan({ cls: "llms-credential-source-grip", text: "⋮⋮", attr: { "aria-hidden": "true" } });
    const statusEl = col.createDiv({ cls: "llms-credential-source-status" });
    let button = null;
    if (hasButton) {
      button = col.createEl("button", { cls: "llms-credential-source-button", attr: { type: "button" } });
    }
    return { col, statusEl, button };
  };

  const items = {};
  for (const spec of columns) items[spec.source] = makeColumn(spec.source, spec.title, spec.hasButton);

  const moveSource = (source, targetSource) => {
    if (!source || !targetSource || source === targetSource) return;
    const order = [...getOrder()];
    const from = order.indexOf(source);
    const to = order.indexOf(targetSource);
    if (from === -1 || to === -1) return;
    order.splice(from, 1);
    order.splice(to, 0, source);
    return onReorder(order);
  };

  for (const [source, { col }] of Object.entries(items)) {
    col.draggable = true;
    col.addEventListener?.("dragstart", event => {
      draggedSource = source;
      col.classList?.toggle("is-dragging", true);
      event?.dataTransfer?.setData?.("text/plain", source);
      if (event?.dataTransfer) event.dataTransfer.effectAllowed = "move";
    });
    col.addEventListener?.("dragend", () => {
      draggedSource = null;
      for (const item of Object.values(items)) {
        item.col.classList?.toggle("is-dragging", false);
        item.col.classList?.toggle("is-drag-over", false);
      }
    });
    col.addEventListener?.("dragover", event => {
      if (!draggedSource || draggedSource === source) return;
      event?.preventDefault?.();
      if (event?.dataTransfer) event.dataTransfer.dropEffect = "move";
      col.classList?.toggle("is-drag-over", true);
    });
    col.addEventListener?.("dragleave", () => {
      col.classList?.toggle("is-drag-over", false);
    });
    col.addEventListener?.("drop", event => {
      event?.preventDefault?.();
      col.classList?.toggle("is-drag-over", false);
      const from = draggedSource || event?.dataTransfer?.getData?.("text/plain");
      draggedSource = null;
      return moveSource(from, source);
    });
  }

  const renderOrder = order => {
    order.forEach((source, index) => {
      const col = items[source]?.col;
      if (!col) return;
      for (let p = 1; p <= 3; p++) col.classList?.toggle(`is-priority-${p}`, p === index + 1);
      if (col.attr) col.attr["data-priority"] = String(index + 1);
      col.setAttribute?.("data-priority", String(index + 1));
      row.appendChild?.(col);
    });
    // Keep mock DOM children ordered in tests that lack appendChild.
    if (!row.appendChild && Array.isArray(row.children)) {
      row.children = order.map(source => items[source]?.col).filter(Boolean);
    }
  };

  return { row, note, items, renderOrder };
}

// Global credential-order controls encapsulated in one "Credential order" card with the dropdown at the bottom.
function globalCredentialOrder(el, { getOrder, onChange }) {
  let dropdown = null;
  const box = el.createDiv({ cls: "llms-credential-order-box" });
  new Setting(box).setName(t("settings.credentials.globalOrderName")).setDesc(t("settings.credentials.globalOrderDesc")).setHeading();
  const labels = {
    obsidian: t("settings.credentials.source.obsidian"),
    vault: t("settings.credentials.source.vault"),
    environment: t("settings.credentials.source.environment")
  };
  const priorityLabels = [
    t("settings.credentials.priorityFirst"),
    t("settings.credentials.prioritySecond"),
    t("settings.credentials.priorityThird")
  ];
  const { renderOrder, items } = draggableOrderRow(box, {
    columns: CREDENTIAL_SOURCES.map(source => ({ source, title: labels[source], hasButton: false })),
    getOrder,
    onReorder: order => {
      dropdown?.setValue(order.join(","));
      updateOrder(order);
      return onChange(order);
    }
  });
  const updateOrder = order => {
    renderOrder(order);
    order.forEach((source, index) => {
      const item = items[source];
      if (item) item.statusEl.setText(priorityLabels[index] || "");
    });
  };
  const initial = getOrder();
  updateOrder(initial);
  dropdown = addOrderDropdown(new Setting(box).setName(t("settings.credentials.orderSelectName")),
    { value: initial, allowGlobal: false, onChange: order => { updateOrder(order); return onChange(order); } });
}

// Controls for one credential target (a provider or ChromaDB). `target` reads and writes its fields:
// { secretName, vaultValue, order } with setters, plus candidates() (ranked, see credentialCandidates), matches()
// (Keychain entries suggested for it), changed() (called after every edit, e.g. to save) and vaultState() (whether
// vault keys are encrypted: "off", "locked" or "unlocked"; see vault-crypto.js).
function credentialControls(el, app, target) {
  const secure = secureStorageAvailable(app);
  let status = null;
  let orderDropdown = null;

  const box = el.createDiv({ cls: "llms-credential-order-box" });
  new Setting(box).setName(t("settings.credentials.orderName")).setDesc(t("settings.credentials.orderDesc")).setHeading();

  const { items, renderOrder } = draggableOrderRow(box, {
    columns: [
      { source: "obsidian", title: t("settings.credentials.source.obsidian"), hasButton: secure },
      { source: "vault", title: t("settings.credentials.source.vault"), hasButton: true },
      { source: "environment", title: t("settings.credentials.source.environment"), hasButton: false }
    ],
    getOrder: () => target.candidates().map(candidate => candidate.source),
    onReorder: order => {
      target.order = order;
      orderDropdown?.setValue(order.join(","));
      return update();
    }
  });
  const obsidianCol = items.obsidian;
  const vaultCol = items.vault;
  const envCol = items.environment;

  const renderState = () => {
    const candidates = target.candidates();
    const used = candidates.find(candidate => candidate.value) || { source: "" };
    const obsidianCandidate = candidates.find(candidate => candidate.source === "obsidian");
    const envCandidate = candidates.find(candidate => candidate.source === "environment");
    const vaultState = target.vaultState?.() || "off";

    renderOrder(candidates.map(candidate => candidate.source));

    // Obsidian Keychain column
    obsidianCol.col.classList.toggle("is-active", used.source === "obsidian");
    if (!secure) {
      obsidianCol.statusEl.setText(t("settings.credentials.sourceUnavailable"));
      obsidianCol.statusEl.className = "llms-credential-source-status";
    } else if (obsidianCandidate?.value) {
      obsidianCol.statusEl.setText(t("settings.credentials.sourceLinked", { name: obsidianCandidate.detail }));
      obsidianCol.statusEl.className = "llms-credential-source-status is-found";
      obsidianCol.button.textContent = t("settings.credentials.edit");
    } else if (target.secretName) {
      obsidianCol.statusEl.setText(t("settings.credentials.sourceMissingNamed", { name: target.secretName }));
      obsidianCol.statusEl.className = "llms-credential-source-status is-missing";
      obsidianCol.button.textContent = t("settings.credentials.edit");
    } else {
      const matchCount = target.matches().length;
      obsidianCol.statusEl.setText(matchCount
        ? t("settings.credentials.sourceSuggested", { count: matchCount })
        : t("settings.credentials.sourceNotLinked"));
      obsidianCol.statusEl.className = "llms-credential-source-status";
      obsidianCol.button.textContent = t("settings.credentials.configure");
    }

    // Vault key column
    vaultCol.col.classList.toggle("is-active", used.source === "vault");
    if (vaultState === "locked") {
      vaultCol.statusEl.setText(t("settings.credentials.sourceLocked"));
      vaultCol.statusEl.className = "llms-credential-source-status is-locked";
      vaultCol.button.textContent = t("settings.credentials.edit");
      vaultCol.button.disabled = true;
    } else if (target.vaultValue) {
      vaultCol.statusEl.setText(vaultState === "unlocked"
        ? t("settings.credentials.sourceEncrypted")
        : t("settings.credentials.sourceSet"));
      vaultCol.statusEl.className = "llms-credential-source-status is-found";
      vaultCol.button.textContent = t("settings.credentials.edit");
      vaultCol.button.disabled = false;
    } else {
      vaultCol.statusEl.setText(t("settings.credentials.sourceNotSet"));
      vaultCol.statusEl.className = "llms-credential-source-status";
      vaultCol.button.textContent = t("settings.credentials.configure");
      vaultCol.button.disabled = false;
    }

    // Environment column
    envCol.col.classList.toggle("is-active", used.source === "environment");
    if (envCandidate?.value) {
      envCol.statusEl.setText(t("settings.credentials.environmentFound", { name: envCandidate.detail }));
      envCol.statusEl.className = "llms-credential-source-status is-found";
    } else {
      envCol.statusEl.setText(t("settings.credentials.environmentMissing"));
      envCol.statusEl.className = "llms-credential-source-status";
    }

    if (status) status.setDesc(describeCandidate(used));
  };

  const update = async () => {
    await target.changed?.();
    renderState();
  };

  if (obsidianCol.button) {
    obsidianCol.button.addEventListener("click", () => new ObsidianSecretModal(app, target, update).open());
  }
  vaultCol.button.addEventListener("click", () => new VaultKeyModal(app, target, target.vaultState?.() || "off", update).open());

  status = new Setting(box).setName(t("settings.credentials.statusName"));
  orderDropdown = addOrderDropdown(new Setting(box).setName(t("settings.credentials.orderSelectName")),
    { value: target.order, allowGlobal: true, onChange: order => { target.order = order; return update(); } });

  renderState();
}

module.exports = { addOrderDropdown, credentialControls, globalCredentialOrder };
