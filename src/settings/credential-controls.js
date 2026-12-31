const obsidian = require("obsidian");
const { Setting } = obsidian;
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
  setting.addDropdown(dropdown => {
    if (allowGlobal) dropdown.addOption(GLOBAL_ORDER, t("settings.credentials.useGlobalOrder"));
    for (const order of permutations([...CREDENTIAL_SOURCES])) dropdown.addOption(order.join(","), orderLabel(order));
    dropdown.setValue(Array.isArray(value) ? value.join(",") : GLOBAL_ORDER)
      .onChange(selected => onChange(selected === GLOBAL_ORDER ? null : selected.split(",")));
  });
}

function describeCandidate(candidate) {
  if (!candidate.source) return t("settings.credentials.inUseNone");
  return candidate.detail
    ? t("settings.credentials.inUseDetail", { source: sourceLabel(candidate.source), detail: candidate.detail })
    : t("settings.credentials.inUse", { source: sourceLabel(candidate.source) });
}

// Controls for one credential target (a provider or ChromaDB). `target` reads and writes its fields:
// { secretName, vaultValue, order } with setters, plus candidates() (ranked, see credentialCandidates), matches()
// (Keychain entries suggested for it), changed() (called after every edit, e.g. to save) and vaultState() (whether
// vault keys are encrypted: "off", "locked" or "unlocked"; see vault-crypto.js).
function credentialControls(el, app, target) {
  const secure = secureStorageAvailable(app);
  let status = null;
  const update = async () => {
    await target.changed?.();
    const used = target.candidates().find(candidate => candidate.value) || { source: "" };
    status.setDesc(describeCandidate(used));
  };

  if (secure) {
    const secretSetting = new Setting(el).setName(t("settings.credentials.obsidianName"))
      .setDesc(t("settings.credentials.obsidianDesc"));
    let component = null;
    const onSecretChange = value => { target.secretName = value || ""; return update(); };
    if (typeof obsidian.SecretComponent === "function") {
      const create = controlEl => {
        component = new obsidian.SecretComponent(app, controlEl).setValue(target.secretName || "").onChange(onSecretChange);
        return component;
      };
      if (typeof secretSetting.addComponent === "function") secretSetting.addComponent(create);
      else create(secretSetting.controlEl);
    } else {
      secretSetting.addText(text => text.setValue(target.secretName || "").onChange(value => onSecretChange(value.trim())));
    }
    for (const id of target.matches()) {
      new Setting(el).setName(t("settings.credentials.detectedName", { name: id }))
        .setDesc(t("settings.credentials.detectedDesc"))
        .addButton(button => button.setButtonText(t("settings.credentials.useDetected")).onClick(() => {
          component?.setValue(id);
          return onSecretChange(id);
        }));
    }
  }

  const vaultState = target.vaultState?.() || "off";
  const vaultDesc = vaultState === "locked" ? t("settings.credentials.vaultLockedDesc")
    : vaultState === "unlocked" ? t("settings.credentials.vaultEncryptedDesc") : t("settings.credentials.vaultDesc");
  new Setting(el).setName(t("settings.credentials.vaultName")).setDesc(vaultDesc)
    .addText(text => {
      text.inputEl.type = "password";
      text.setValue(target.vaultValue || "").onChange(value => { target.vaultValue = value.trim(); return update(); });
      // While locked the field is empty; editing it would replace the encrypted key.
      if (vaultState === "locked") text.setDisabled(true);
    });

  const environment = target.candidates().find(candidate => candidate.source === "environment");
  new Setting(el).setName(t("settings.credentials.environmentName")).setDesc(environment?.value
    ? t("settings.credentials.environmentFound", { name: environment.detail })
    : t("settings.credentials.environmentMissing"));

  addOrderDropdown(new Setting(el).setName(t("settings.credentials.orderName")).setDesc(t("settings.credentials.orderDesc")),
    { value: target.order, allowGlobal: true, onChange: order => { target.order = order; return update(); } });

  status = new Setting(el).setName(t("settings.credentials.statusName"));
  const used = target.candidates().find(candidate => candidate.value) || { source: "" };
  status.setDesc(describeCandidate(used));
}

module.exports = { addOrderDropdown, credentialControls };
