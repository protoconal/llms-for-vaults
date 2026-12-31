const { Modal, Notice, Setting } = require("obsidian");
const { randomUUID } = require("node:crypto");
const { MODEL_KINDS, applyModelSelection, fetchProviderModels, validateProvider, modelChoiceValue, selectModel } = require("./model-providers");
const { saveSetting } = require("./save-setting");
const { clearProviderSecret, matchingSecrets, providerCandidates, providerCredential } = require("./secrets");
const { credentialControls, globalCredentialOrder } = require("./credential-controls");
const { t } = require("../shared/i18n");

class DiscoverModelsModal extends Modal {
  constructor(app, plugin, provider, discovered, onSaved) {
    super(app);
    this.plugin = plugin;
    this.provider = provider;
    this.discovered = discovered;
    this.onSaved = onSaved;
    this.kind = "chat";
    this.filter = "";
    this.selected = { chat: new Set(), embedding: new Set() };
  }
  onOpen() {
    this.titleEl.setText(t("settings.providers.addModelsTitle", { provider: this.provider.name }));
    new Setting(this.contentEl).setName(t("settings.providers.modelTypeName"))
      .setDesc(t("settings.providers.modelTypeDesc"))
      .addDropdown(dropdown => dropdown
        .addOption("chat", t("settings.providers.chatModelsOption"))
        .addOption("embedding", t("settings.providers.embeddingModelsOption"))
        .setValue(this.kind)
        .onChange(value => { this.kind = value; this.renderList(); }));
    new Setting(this.contentEl).setName(t("settings.providers.filterName"))
      .addText(text => text.setPlaceholder(t("settings.providers.filterPlaceholder")).onChange(value => {
        this.filter = value.trim().toLowerCase();
        this.renderList();
      }));
    this.listEl = this.contentEl.createDiv({ cls: "llms-model-picker-list" });
    this.statusSetting = new Setting(this.contentEl);
    this.statusSetting.addButton(button => {
      this.saveButton = button;
      button.setButtonText(t("settings.providers.addSelected")).setCta().onClick(() => this.saveSelected());
    });
    this.renderList();
  }
  renderList() {
    this.listEl.empty();
    const existing = new Set(this.provider[`${this.kind}Models`] || []);
    const all = this.discovered[this.kind] || [];
    const matching = this.filter ? all.filter(id => id.toLowerCase().includes(this.filter)) : all;
    if (!matching.length) {
      this.listEl.createDiv({ cls: "setting-item-description", text: all.length ? t("settings.providers.noModelsMatch") : t("settings.providers.noModelsAvailable") });
    } else {
      for (const id of matching) {
        const already = existing.has(id);
        new Setting(this.listEl).setName(id).setDesc(already ? t("settings.providers.alreadyAdded") : "")
          .addToggle(toggle => toggle
            .setValue(already || this.selected[this.kind].has(id))
            .setDisabled(already)
            .onChange(checked => {
              if (checked) this.selected[this.kind].add(id);
              else this.selected[this.kind].delete(id);
              this.updateSummary();
            }));
      }
    }
    this.updateSummary();
  }
  updateSummary() {
    const total = this.selected.chat.size + this.selected.embedding.size;
    this.statusSetting.setDesc(total ? t("settings.providers.modelsSelected", { count: total }) : t("settings.providers.selectModelsPrompt"));
    this.saveButton.setDisabled(total === 0);
  }
  async saveSelected() {
    const total = this.selected.chat.size + this.selected.embedding.size;
    if (!total) return;
    this.saveButton.setDisabled(true);
    const settings = this.plugin.settings;
    const previous = {
      ...settings,
      modelProviders: settings.modelProviders.map(item => ({
        ...item, chatModels: [...item.chatModels], embeddingModels: [...item.embeddingModels]
      }))
    };
    try {
      const target = settings.modelProviders.find(item => item.id === this.provider.id);
      if (!target) throw new Error(t("settings.providers.providerMissing"));
      for (const kind of MODEL_KINDS) {
        const property = `${kind}Models`;
        const additions = [...this.selected[kind]].filter(id => !target[property].includes(id));
        target[property] = [...target[property], ...additions];
      }
      validateProvider(target, settings);
      for (const kind of MODEL_KINDS) applyModelSelection(settings, kind, this.app);
      await this.plugin.saveSettings();
    } catch (error) {
      Object.assign(settings, previous);
      this.statusSetting.setDesc(error.message);
      new Notice(t("settings.providers.modelsNotAdded", { error: error.message }), 10000);
      this.saveButton.setDisabled(false);
      return;
    }
    this.close();
    new Notice(t("settings.providers.modelsAdded", { count: total, provider: this.provider.name }));
    this.onSaved();
  }
  onClose() { this.contentEl.empty(); }
}

class ProviderModal extends Modal {
  constructor(app, plugin, provider, onSaved) {
    super(app);
    this.plugin = plugin;
    this.onSaved = onSaved;
    this.provider = provider ? { ...provider } : {
      id: randomUUID(), name: "", type: "openai", url: "", secretName: "", vaultKey: "", credentialOrder: null,
      chatModels: [], embeddingModels: []
    };
  }
  onOpen() {
    const provider = this.provider;
    this.modalEl?.addClass?.("llms-provider-modal");
    this.titleEl.setText(t("settings.providers.providerModalTitle"));
    new Setting(this.contentEl).setName(t("settings.providers.providerNameName"))
      .addText(text => text.setValue(provider.name).onChange(value => { provider.name = value.trim(); }));
    new Setting(this.contentEl).setName(t("settings.providers.apiTypeName"))
      .addDropdown(dropdown => dropdown.addOption("ollama", t("settings.providers.apiTypeOllama")).addOption("openai", t("settings.providers.apiTypeOpenai"))
        .setValue(provider.type).onChange(value => { provider.type = value; }));
    new Setting(this.contentEl).setName(t("settings.providers.baseUrlName")).setDesc(t("settings.providers.baseUrlDesc"))
      .addText(text => text.setValue(provider.url).onChange(value => { provider.url = value.trim(); }));
    new Setting(this.contentEl).setName(t("settings.providers.apiKeyHeading")).setHeading();
    const settings = this.plugin.settings;
    credentialControls(this.contentEl, this.app, {
      get secretName() { return provider.secretName; }, set secretName(value) { provider.secretName = value; },
      get vaultValue() { return provider.vaultKey; }, set vaultValue(value) { provider.vaultKey = value; },
      get order() { return provider.credentialOrder; }, set order(value) { provider.credentialOrder = value; },
      candidates: () => providerCandidates(this.app, settings, provider),
      matches: () => matchingSecrets(this.app, provider),
      vaultState: () => this.plugin.vaultEncryption?.status || "off"
    });
    for (const [kind, label] of [["chat", t("settings.providers.chatModelsName")], ["embedding", t("settings.providers.embeddingModelsName")]]) {
      const property = `${kind}Models`;
      const field = new Setting(this.contentEl).setName(label).setDesc(t("settings.providers.modelListDesc"))
        .addTextArea(text => text.setValue(provider[property].join("\n")).onChange(value => {
          provider[property] = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        }));
      field.settingEl?.addClass?.("llms-textarea-setting");
    }
    const status = new Setting(this.contentEl);
    status.addButton(button => button.setButtonText(t("settings.providers.save")).setCta().onClick(async () => {
      button.setDisabled(true);
      const settings = this.plugin.settings;
      const previous = { ...settings, modelProviders: [...settings.modelProviders] };
      try {
        validateProvider(provider, settings);
        const providers = settings.modelProviders;
        const index = providers.findIndex(item => item.id === provider.id);
        if (index < 0) providers.push(provider); else providers[index] = provider;
        for (const kind of MODEL_KINDS) {
          const selection = settings[`${kind}Selection`];
          if (selection?.providerId === provider.id && selection.model === "" && provider[`${kind}Models`].length) {
            settings[`${kind}Selection`] = { providerId: provider.id, model: provider[`${kind}Models`][0] };
          }
          applyModelSelection(settings, kind, this.app);
        }
        await this.plugin.saveSettings();
      } catch (error) {
        Object.assign(settings, previous);
        status.setDesc(error.message);
        new Notice(t("settings.providers.providerNotSaved", { error: error.message }), 10000);
        button.setDisabled(false);
        return;
      }
      button.setDisabled(false);
      this.close();
      this.onSaved();
    }));
  }
  onClose() { this.contentEl.empty(); }
}

function providersTab(el, plugin, refresh) {
  new Setting(el).setName(t("settings.providers.heading")).setHeading()
    .setDesc(t("settings.providers.headingDesc"));
  el.createDiv({ cls: "llms-notice", text: t("settings.providers.keyStorageNotice") });
  globalCredentialOrder(el, {
    getOrder: () => plugin.settings.credentialOrder,
    onChange: async order => {
      try {
        await saveSetting(plugin, "credentialOrder", order);
        plugin.refreshCredentials?.();
      } catch (error) { new Notice(t("settings.credentials.orderNotSaved", { error: error.message }), 10000); }
    }
  });
  new Setting(el).setName(t("settings.providers.addProviderName"))
    .addButton(button => button.setButtonText(t("settings.providers.addProviderButton")).onClick(() => new ProviderModal(plugin.app, plugin, null, refresh).open()));
  for (const provider of plugin.settings.modelProviders) {
    const active = MODEL_KINDS.filter(kind => plugin.settings[`${kind}Selection`]?.providerId === provider.id);
    const providerType = provider.type === "ollama" ? t("settings.providers.apiTypeOllama") : t("settings.providers.apiTypeOpenai");
    const setting = new Setting(el).setName(provider.name)
      .setDesc(active.length
        ? t("settings.providers.providerSummaryActive", { type: providerType, url: provider.url, kinds: active.join(", ") })
        : t("settings.providers.providerSummary", { type: providerType, url: provider.url }));
    setting.addButton(button => button.setButtonText(t("settings.providers.addModelsButton")).onClick(async () => {
      button.setDisabled(true).setButtonText(t("settings.providers.loadingModels"));
      try {
        const discovered = await fetchProviderModels(provider, providerCredential(plugin.app, plugin.settings, provider).value);
        new DiscoverModelsModal(plugin.app, plugin, provider, discovered, refresh).open();
      } catch (error) {
        new Notice(t("settings.providers.fetchModelsFailed", { provider: provider.name, error: error.message }), 10000);
      } finally {
        button.setDisabled(false).setButtonText(t("settings.providers.addModelsButton"));
      }
    }));
    setting.addButton(button => button.setButtonText(t("settings.providers.edit")).onClick(() => new ProviderModal(plugin.app, plugin, provider, refresh).open()));
    setting.addButton(button => button.setButtonText(t("settings.providers.remove")).setDisabled(active.length > 0).onClick(async () => {
      if (MODEL_KINDS.some(kind => plugin.settings[`${kind}Selection`]?.providerId === provider.id)) {
        new Notice(t("settings.providers.removeActiveProvider"));
        return;
      }
      try { await saveSetting(plugin, "modelProviders", plugin.settings.modelProviders.filter(item => item.id !== provider.id)); }
      catch (error) {
        new Notice(t("settings.providers.providerNotRemoved", { error: error.message }), 10000);
        return;
      }
      clearProviderSecret(plugin.app, provider, plugin.settings);
      refresh();
    }));
  }
}

function modelSelector(el, plugin, kind) {
  const selection = plugin.settings[`${kind}Selection`];
  const setting = new Setting(el).setName(kind === "chat" ? t("settings.providers.chatModelName") : t("settings.providers.embeddingModelName"))
    .setDesc(kind === "embedding"
      ? t("settings.providers.embeddingModelDesc")
      : t("settings.providers.chatModelDesc"));
  setting.addDropdown(dropdown => {
    for (const provider of plugin.settings.modelProviders) {
      for (const model of provider[`${kind}Models`]) {
        dropdown.addOption(modelChoiceValue(provider.id, model), `${provider.name}: ${model}`);
      }
    }
    dropdown.setValue(modelChoiceValue(selection.providerId, selection.model)).onChange(async value => {
      try {
        await selectModel(plugin, kind, value);
      } catch (error) {
        const restored = plugin.settings[`${kind}Selection`];
        dropdown.setValue(modelChoiceValue(restored.providerId, restored.model));
        new Notice(t("settings.providers.modelNotSelected", { error: error.message }), 10000);
      }
    });
  });
}

module.exports = { providersTab, modelSelector };
