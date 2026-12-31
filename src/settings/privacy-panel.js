const { randomUUID } = require("node:crypto");
const { Modal, Setting, Notice } = require("obsidian");
const { ALL_VAULT_CONTENT, exportPiiRules, importPiiRules, validatePiiRules } = require("../policy/pii-rules");
const { ruleColor, sanitizeRuleColors } = require("./rule-colors");
const { privacyToolTargets } = require("../policy/privacy-targets");
const { TOOL_NAMES, sanitizeHostList } = require("./settings-schema");
const { DLP_DEFAULTS } = require("../shared/constants");
const { validateDlpSettings, scanDlp } = require("../policy/llm-dlp");
const { saveSetting } = require("./save-setting");
const { addPiiPolicyOptions } = require("./controls");
const { piiDefaultPolicyOrAsk } = require("../policy/policy-values");
const { t } = require("../shared/i18n");

const EXAMPLE_MEDIA_HOST = "upload.wikimedia.org";

class RuleTargetsModal extends Modal {
  constructor(app, ruleName, options, selected, onSubmit) {
    super(app);
    this.ruleName = ruleName;
    this.options = options;
    this.all = selected.includes(ALL_VAULT_CONTENT);
    this.tools = new Set(selected.filter(value => value !== ALL_VAULT_CONTENT));
    this.onSubmit = onSubmit;
  }
  onOpen() {
    this.titleEl.setText(t("settings.privacy.targetsModalTitle", { rule: this.ruleName || t("settings.privacy.targetsModalRuleFallback") }));
    this.render();
  }
  render() {
    const { contentEl } = this;
    contentEl.empty();
    new Setting(contentEl).setName(t("settings.privacy.allOutboundName"))
      .setDesc(t("settings.privacy.allOutboundDesc"))
      .addToggle(toggle => toggle.setValue(this.all).onChange(value => { this.all = value; this.render(); }));
    if (!this.all) {
      const list = contentEl.createDiv({ cls: "llms-targets-list" });
      for (const [value, label] of this.options) {
        new Setting(list).setName(label).addToggle(toggle => toggle.setValue(this.tools.has(value)).onChange(on => {
          if (on) this.tools.add(value); else this.tools.delete(value);
          save.setDisabled(!this.tools.size);
        }));
      }
    }
    const footer = new Setting(contentEl);
    footer.addButton(b => b.setButtonText(t("settings.privacy.cancel")).onClick(() => this.close()));
    const save = footer.addButton(b => b.setButtonText(t("settings.privacy.apply")).setCta().onClick(() => {
      this.onSubmit(this.all ? [ALL_VAULT_CONTENT] : this.options.map(([value]) => value).filter(value => this.tools.has(value)));
      this.close();
    })).components[1];
    save.setDisabled(!this.all && !this.tools.size);
  }
  onClose() { this.contentEl.empty(); }
}

function privacyPanel(el, plugin, { app, redraw }) {
    const privacyCard = (title) => {
      const card = el.createEl("details", { cls: "llms-privacy-card", attr: { open: "" } });
      card.open = true;
      card.createEl("summary", { cls: "llms-privacy-card-summary", text: title });
      return card.createDiv({ cls: "llms-privacy-card-body" });
    };

    const dlpCard = privacyCard(t("settings.privacy.dlpCardTitle"));
    dlpCard.createDiv({ cls: "llms-notice", text: t("settings.privacy.dlpNotice", { command: "ollama pull qwen3:4b" }) });
    new Setting(dlpCard).setName(t("settings.privacy.dlpEnabledName"))
      .setDesc(t("settings.privacy.dlpEnabledDesc"))
      .addToggle(toggle => toggle.setValue(plugin.settings.dlpEnabled === true).onChange(async value => {
        try {
          if (value) validateDlpSettings(plugin.settings);
          await saveSetting(plugin, "dlpEnabled", value);
        } catch (error) {
          toggle.setValue(plugin.settings.dlpEnabled === true);
          new Notice(t("settings.privacy.dlpSettingNotSaved", { message: error.message }));
        }
      }));
    new Setting(dlpCard).setName(t("settings.privacy.dlpAllowRemoteDevName"))
      .setDesc(t("settings.privacy.dlpAllowRemoteDevDesc"))
      .addToggle(toggle => toggle.setValue(plugin.settings.dlpAllowRemoteDev === true).onChange(async value => {
        try {
          validateDlpSettings({ ...plugin.settings, dlpAllowRemoteDev: value });
          await saveSetting(plugin, "dlpAllowRemoteDev", value);
        } catch (error) {
          toggle.setValue(plugin.settings.dlpAllowRemoteDev === true);
          new Notice(t("settings.privacy.dlpDevBypassNotSaved", { message: error.message }));
        }
      }));
    for (const [key, name] of [["dlpUrl", t("settings.privacy.dlpUrlName")], ["dlpModel", t("settings.privacy.dlpModelName")]]) {
      new Setting(dlpCard).setName(name).addText(text => {
        text.setValue(plugin.settings[key] ?? DLP_DEFAULTS[key]);
        text.inputEl.addEventListener("blur", async () => {
          try {
            const value = text.getValue().trim();
            validateDlpSettings({ ...plugin.settings, [key]: value });
            await saveSetting(plugin, key, value);
          } catch (error) {
            text.setValue(plugin.settings[key] ?? DLP_DEFAULTS[key]);
            new Notice(t("settings.privacy.dlpSettingNotSaved", { message: error.message }));
          }
        });
      });
    }
    new Setting(dlpCard).setName(t("settings.privacy.dlpTestName"))
      .setDesc(t("settings.privacy.dlpTestDesc"))
      .addButton(button => button.setButtonText(t("settings.privacy.dlpTestButton")).onClick(async () => {
        button.setDisabled(true);
        try {
          const findings = await scanDlp({ ...plugin.settings, dlpEnabled: true },
            { content: "My medical record says I have type 2 diabetes and take metformin daily." });
          if (!findings.some(finding => finding.ruleId === "llm-dlp:health")) {
            throw new Error(t("settings.privacy.dlpTestNotFlagged"));
          }
          new Notice(t("settings.privacy.dlpTestPassed"));
        } catch (error) { new Notice(t("settings.privacy.dlpTestFailed", { message: error.message })); }
        finally { button.setDisabled(false); }
      }));

    const privacyTargets = privacyToolTargets(plugin, TOOL_NAMES);
    const toolNames = privacyTargets.map(([name]) => name);
    const readRules = () => Array.isArray(plugin.settings.piiRules) ? plugin.settings.piiRules : [];
    const saveRules = async (rules, validationSetting = null) => {
      try {
        plugin.settings.piiRules = validatePiiRules(rules, toolNames, { allowEmptyPatterns: true });
        await plugin.saveSettings();
        if (validationSetting) validationSetting.setDesc(t("settings.privacy.patternSaved"));
        return true;
      } catch (error) {
        if (validationSetting) validationSetting.setDesc(error.message);
        else new Notice(t("settings.privacy.rulesNotSaved", { message: error.message }));
        return false;
      }
    };
    // Rule colours are display preferences kept outside the rules (and outside exported rule files).
    const saveColors = async colors => {
      const previous = plugin.settings.piiRuleColors;
      plugin.settings.piiRuleColors = sanitizeRuleColors(colors);
      try { await plugin.saveSettings(); }
      catch (error) {
        plugin.settings.piiRuleColors = previous;
        new Notice(t("settings.privacy.ruleColorNotSaved", { message: error.message }));
      }
    };
    const patternsCard = privacyCard(t("settings.privacy.patternsCardTitle"));
    patternsCard.createDiv({ cls: "llms-notice", text: t("settings.privacy.patternsNotice") });
    new Setting(patternsCard).setName(t("settings.privacy.piiScanEnabledName"))
      .setDesc(t("settings.privacy.piiScanEnabledDesc"))
      .addToggle(toggle => toggle.setValue(plugin.settings.piiScanEnabled === true).onChange(async value => {
        try {
          await saveSetting(plugin, "piiScanEnabled", value);
        } catch (error) {
          toggle.setValue(plugin.settings.piiScanEnabled === true);
          new Notice(t("settings.privacy.piiScanNotSaved", { message: error.message }));
        }
      }));
    const defaultPolicySetting = new Setting(patternsCard)
      .setName(t("settings.privacy.defaultPolicyName"))
      .setDesc(t("settings.privacy.defaultPolicyDesc"))
      .addDropdown(dropdown => addPiiPolicyOptions(dropdown)
        .setValue(piiDefaultPolicyOrAsk(plugin.settings.defaultPiiPolicy))
        .onChange(async value => {
          const previous = plugin.settings.defaultPiiPolicy;
          try { await saveSetting(plugin, "defaultPiiPolicy", piiDefaultPolicyOrAsk(value)); }
          catch (error) {
            dropdown.setValue(piiDefaultPolicyOrAsk(previous));
            new Notice(t("settings.privacy.defaultPolicyNotSaved", { message: error.message }));
          }
        }));
    defaultPolicySetting.settingEl?.addClass?.("llms-policy-default");
    const importInput = patternsCard.createEl("input", { attr: { type: "file", accept: "application/json,.json" } });
    importInput.hidden = true;
    importInput.onchange = async () => {
      const file = importInput.files && importInput.files[0];
      if (!file) return;
      try {
        const merged = importPiiRules(await file.text(), readRules(), toolNames);
        plugin.settings.piiRules = merged;
        await plugin.saveSettings();
        new Notice(t("settings.privacy.importSucceeded", { ruleCount: merged.length }));
        redraw();
      } catch (error) {
        new Notice(t("settings.privacy.importFailed", { message: error.message }));
      } finally { importInput.value = ""; }
    };
    new Setting(patternsCard).setName(t("settings.privacy.importExportName"))
      .setDesc(t("settings.privacy.importExportDesc"))
      .addButton(b => b.setButtonText(t("settings.privacy.importButton")).onClick(() => importInput.click()))
      .addButton(b => b.setButtonText(t("settings.privacy.exportButton")).onClick(() => {
        try {
          const json = exportPiiRules(readRules(), toolNames);
          const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
          const link = patternsCard.createEl("a", { attr: { href: url, download: "llms-privacy-rules.json" } });
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (error) { new Notice(t("settings.privacy.exportFailed", { message: error.message })); }
      }));
    const targetOptions = [[ALL_VAULT_CONTENT, t("settings.privacy.allOutboundName")], ...privacyTargets];
    const table = patternsCard.createEl("table", { cls: "llms-rules-table" });
    const headRow = table.createEl("thead").createEl("tr");
    for (const label of [t("settings.privacy.columnName"), t("settings.privacy.columnPattern"), t("settings.privacy.columnTargets"), ""]) headRow.createEl("th", { text: label });
    const body = table.createEl("tbody");
    const rules = readRules();
    if (!rules.length) body.createEl("tr").createEl("td", { cls: "llms-rules-empty", text: t("settings.privacy.noRules"), attr: { colspan: "4" } });
    for (const rule of rules) {
      const row = body.createEl("tr", { cls: "llms-rule-row" });
      const update = (patch, cell) => saveRules(
        readRules().map(current => current.id === rule.id ? { ...current, ...patch } : current), cell);
      const field = (cell, input) => {
        const status = cell.createDiv({ cls: "llms-rule-status" });
        return async patch => {
          const ok = await update(patch, { setDesc: message => status.setText(message === t("settings.privacy.patternSaved") ? "" : message) });
          input.toggleClass("is-invalid", !ok);
        };
      };

      const nameCell = row.createEl("td");
      const nameLine = nameCell.createDiv({ cls: "llms-rule-name-line" });
      // The circle identifies the rule (also in the approval prompt); selecting it opens the colour picker.
      const swatch = nameLine.createEl("input", { cls: "llms-rule-color", attr: { type: "color", "aria-label": t("settings.privacy.ruleColorLabel", { rule: rule.name }), title: t("settings.privacy.ruleColorTitle") } });
      swatch.value = ruleColor(plugin.settings.piiRuleColors, rule.id);
      const nameInput = nameLine.createEl("input", { attr: { type: "text", "aria-label": t("settings.privacy.ruleNameLabel") } });
      nameInput.value = rule.name;
      const saveName = field(nameCell, nameInput);
      nameInput.oninput = () => saveName({ name: nameInput.value });
      swatch.onchange = async () => {
        await saveColors({ ...sanitizeRuleColors(plugin.settings.piiRuleColors), [rule.id]: swatch.value });
      };

      const patternCell = row.createEl("td");
      const patternInput = patternCell.createEl("input", { cls: "llms-rule-pattern", attr: { type: "text", spellcheck: "false", "aria-label": t("settings.privacy.columnPattern") } });
      patternInput.value = rule.pattern;
      const savePattern = field(patternCell, patternInput);
      patternInput.oninput = () => savePattern({ pattern: patternInput.value });

      const targetCell = row.createEl("td");
      const toolOptions = targetOptions.filter(([value]) => value !== ALL_VAULT_CONTENT);
      const describeTargets = targets => targets.includes(ALL_VAULT_CONTENT) ? t("settings.privacy.allOutboundName")
        : t("settings.privacy.targetsSummary", { selected: targets.length, total: toolOptions.length });
      const targetButton = targetCell.createEl("button", { cls: "llms-rule-targets", text: describeTargets(rule.targets), attr: { "aria-label": t("settings.privacy.chooseTargetsLabel") } });
      const saveTargets = field(targetCell, targetButton);
      let currentTargets = rule.targets;
      targetButton.onclick = () => new RuleTargetsModal(app, rule.name, toolOptions, currentTargets, async targets => {
        await saveTargets({ targets });
        currentTargets = targets;
        targetButton.setText(describeTargets(targets));
      }).open();

      const actionCell = row.createEl("td", { cls: "llms-rule-actions" });
      const remove = actionCell.createEl("button", { cls: "mod-warning", text: t("settings.privacy.removeRule"), attr: { "aria-label": t("settings.privacy.removeRuleLabel", { rule: rule.name }) } });
      remove.onclick = async () => {
        plugin.settings.piiRules = readRules().filter(current => current.id !== rule.id);
        const { [rule.id]: _removed, ...remaining } = sanitizeRuleColors(plugin.settings.piiRuleColors);
        plugin.settings.piiRuleColors = remaining;
        await plugin.saveSettings();
        redraw();
      };
    }
    new Setting(patternsCard).setName(t("settings.privacy.addRuleName")).setDesc(t("settings.privacy.addRuleDesc"))
      .addButton(b => b.setButtonText(t("settings.privacy.addRuleButton")).onClick(async () => {
        const id = `custom-${randomUUID()}`;
        plugin.settings.piiRules = [...readRules(), { id, name: t("settings.privacy.defaultRuleName"), pattern: "", targets: [ALL_VAULT_CONTENT] }];
        await plugin.saveSettings();
        redraw();
      }));

    const remoteMediaCard = privacyCard(t("settings.privacy.remoteMediaCardTitle"));
    const remoteMediaSetting = new Setting(remoteMediaCard).setName(t("settings.privacy.remoteMediaHostsName"))
      .setDesc(t("settings.privacy.remoteMediaHostsDesc", { example: EXAMPLE_MEDIA_HOST }))
      .addTextArea(text => {
        text.setPlaceholder(EXAMPLE_MEDIA_HOST).setValue((plugin.settings.remoteMediaAllowedHosts || []).join("\n"));
        text.inputEl.rows = 3;
        text.inputEl.addEventListener("blur", async () => {
          const hosts = sanitizeHostList(text.getValue().split(/[\s,]+/));
          plugin.settings.remoteMediaAllowedHosts = hosts;
          text.setValue(hosts.join("\n"));
          await plugin.saveSettings();
        });
      });
    remoteMediaSetting.settingEl?.addClass?.("llms-textarea-setting");
}

module.exports = { privacyPanel };
