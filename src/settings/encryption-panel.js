// The Encryption settings tab and its dialogs: turning encryption of vault keys on and off, unlocking, changing the
// password, remembering the key on this device and the optional password file. See vault-crypto.js.
const { Modal, Notice, Setting } = require("obsidian");
const { secureStorageAvailable } = require("./secrets");
const { keyFileError, vaultFields } = require("./vault-crypto");
const { t } = require("../shared/i18n");

// Asks for a password (twice with `confirm`) and, with `keyFile`, offers the password file instead. `onSubmit`
// receives the password; when it throws, the error is shown and the dialog stays open.
class PasswordModal extends Modal {
  constructor(app, { title, description, submitText, confirm = false, keyFile = null, onSubmit, onDismiss }) {
    super(app);
    Object.assign(this, { title, description, submitText, confirm, keyFile, onSubmit, onDismiss });
    this.submitted = false;
  }
  onOpen() {
    const { contentEl } = this;
    this.titleEl.setText(this.title);
    if (this.description) contentEl.createEl("p", { text: this.description });
    const inputs = [];
    const field = name => new Setting(contentEl).setName(name).addText(text => {
      text.inputEl.type = "password";
      text.inputEl.addEventListener("keydown", event => { if (event.key === "Enter") this.submit(inputs); });
      inputs.push(text);
    });
    field(t("settings.encryption.passwordName"));
    if (this.confirm) field(t("settings.encryption.confirmName"));
    this.errorEl = contentEl.createDiv({ cls: "llms-notice" });
    this.errorEl.hide?.();
    const buttons = new Setting(contentEl);
    if (this.keyFile) {
      buttons.addButton(button => button.setButtonText(t("settings.encryption.useKeyFile")).onClick(async () => {
        try {
          const password = await this.keyFile();
          if (!password) throw new Error(t("settings.encryption.error.keyFileMissing"));
          await this.finish(password);
        } catch (error) { this.showError(error); }
      }));
    }
    buttons.addButton(button => button.setButtonText(this.submitText).setCta().onClick(() => this.submit(inputs)));
    inputs[0]?.inputEl.focus();
  }
  async submit(inputs) {
    const [password, repeated] = inputs.map(input => input.getValue());
    if (!password) return this.showError(new Error(t("settings.encryption.error.enterPassword")));
    if (this.confirm && password !== repeated) return this.showError(new Error(t("settings.encryption.error.mismatch")));
    try { await this.finish(password); }
    catch (error) { this.showError(error); }
  }
  async finish(password) {
    await this.onSubmit(password);
    this.submitted = true;
    this.close();
  }
  showError(error) {
    this.errorEl.setText(error.message);
    this.errorEl.show?.();
  }
  onClose() {
    this.contentEl.empty();
    if (!this.submitted) this.onDismiss?.();
  }
}

class ConfirmModal extends Modal {
  constructor(app, { title, description, confirmText, onConfirm }) {
    super(app);
    Object.assign(this, { title, description, confirmText, onConfirm });
  }
  onOpen() {
    this.titleEl.setText(this.title);
    this.contentEl.createEl("p", { text: this.description });
    new Setting(this.contentEl)
      .addButton(button => button.setButtonText(t("settings.encryption.cancel")).onClick(() => this.close()))
      .addButton(button => button.setButtonText(this.confirmText).setWarning().onClick(async () => {
        this.close();
        try { await this.onConfirm(); }
        catch (error) { new Notice(error.message, 10000); }
      }));
  }
  onClose() { this.contentEl.empty(); }
}

// The password file is offered only when its path is valid; reading it may still find no file.
function keyFileReader(encryption) {
  return encryption.keyFileLocation().kind === "vault" || encryption.keyFileLocation().kind === "external"
    ? () => encryption.readKeyFile()
    : null;
}

// The unlock dialog. At startup, dismissing it leaves the keys locked and says how to unlock later.
function openUnlockModal(plugin, { startup = false, onUnlocked } = {}) {
  const encryption = plugin.vaultEncryption;
  new PasswordModal(plugin.app, {
    title: t("settings.encryption.unlockTitle"),
    description: t("settings.encryption.unlockDesc"),
    submitText: t("settings.encryption.unlock"),
    keyFile: keyFileReader(encryption),
    onSubmit: async password => {
      await encryption.unlockWithPassword(password);
      await plugin.vaultKeysUnlocked();
      new Notice(t("settings.encryption.unlockedNotice"));
      onUnlocked?.();
    },
    onDismiss: () => { if (startup) new Notice(t("settings.encryption.stillLocked"), 10000); }
  }).open();
}

function unlockedByLabel(source) {
  if (source === "remembered") return t("settings.encryption.byRemembered");
  if (source === "file") return t("settings.encryption.byKeyFile");
  return t("settings.encryption.byPassword");
}

function statusText(encryption) {
  if (encryption.status === "off") return t("settings.encryption.statusOff");
  if (encryption.status === "locked") return t("settings.encryption.statusLocked");
  return t("settings.encryption.statusUnlocked", { source: unlockedByLabel(encryption.unlockedBy) });
}

function keyFileText(encryption) {
  const location = encryption.keyFileLocation();
  if (location.kind === "none") return t("settings.encryption.keyFileDesc");
  if (location.kind === "error") return keyFileError(location.error);
  return location.kind === "vault" ? t("settings.encryption.keyFileInVault") : t("settings.encryption.keyFileExternal");
}

function encryptionPanel(el, plugin, redisplay) {
  const { app, settings } = plugin;
  const encryption = plugin.vaultEncryption;
  const save = async () => {
    try { await plugin.saveSettings(); }
    catch (error) { new Notice(t("settings.credentials.notSaved", { error: error.message }), 10000); }
  };

  new Setting(el).setName(t("settings.encryption.heading")).setHeading().setDesc(t("settings.encryption.headingDesc"));
  const status = new Setting(el).setName(t("settings.encryption.statusName")).setDesc(statusText(encryption));

  if (encryption.status === "off") {
    const plaintext = vaultFields(settings).filter(({ holder, field }) => holder[field]).length;
    if (plaintext) status.setDesc(t("settings.encryption.statusOffPlaintext", { count: plaintext }));
    status.addButton(button => button.setButtonText(t("settings.encryption.turnOn")).setCta().onClick(() => new PasswordModal(app, {
      title: t("settings.encryption.turnOnTitle"),
      description: t("settings.encryption.turnOnDesc"),
      submitText: t("settings.encryption.turnOn"),
      confirm: true,
      keyFile: keyFileReader(encryption),
      onSubmit: async password => {
        await encryption.enable(password);
        await plugin.saveSettings();
        new Notice(t("settings.encryption.turnedOn"));
        redisplay();
      }
    }).open()));
  } else if (encryption.status === "locked") {
    status.addButton(button => button.setButtonText(t("settings.encryption.unlock")).setCta()
      .onClick(() => openUnlockModal(plugin, { onUnlocked: redisplay })));
  } else {
    status.addButton(button => button.setButtonText(t("settings.encryption.lock")).onClick(() => {
      plugin.lockVaultKeys();
      redisplay();
    }));
    new Setting(el).setName(t("settings.encryption.changePasswordName")).setDesc(t("settings.encryption.changePasswordDesc"))
      .addButton(button => button.setButtonText(t("settings.encryption.changePassword")).onClick(() => new PasswordModal(app, {
        title: t("settings.encryption.changePasswordName"),
        submitText: t("settings.encryption.changePassword"),
        confirm: true,
        keyFile: keyFileReader(encryption),
        onSubmit: async password => {
          await encryption.changePassword(password);
          await plugin.saveSettings();
          new Notice(t("settings.encryption.passwordChanged"));
          redisplay();
        }
      }).open()));
    if (secureStorageAvailable(app)) {
      new Setting(el).setName(t("settings.encryption.rememberName")).setDesc(t("settings.encryption.rememberDesc"))
        .addToggle(toggle => toggle.setValue(encryption.isRemembered()).onChange(async value => {
          try { await encryption.remember(value); }
          catch (error) { new Notice(error.message, 10000); }
          redisplay();
        }));
    }
    new Setting(el).setName(t("settings.encryption.turnOffName")).setDesc(t("settings.encryption.turnOffDesc"))
      .addButton(button => button.setButtonText(t("settings.encryption.turnOff")).setWarning().onClick(() => new ConfirmModal(app, {
        title: t("settings.encryption.turnOffName"),
        description: t("settings.encryption.turnOffConfirm"),
        confirmText: t("settings.encryption.turnOff"),
        onConfirm: async () => {
          await encryption.disable();
          await plugin.saveSettings();
          new Notice(t("settings.encryption.turnedOff"));
          redisplay();
        }
      }).open()));
  }

  new Setting(el).setName(t("settings.encryption.keyFileHeading")).setHeading();
  const keyFile = new Setting(el).setName(t("settings.encryption.keyFileName")).setDesc(keyFileText(encryption));
  keyFile.addText(text => text.setPlaceholder(t("settings.encryption.keyFilePlaceholder", { configDir: app.vault?.configDir || ".obsidian" }))
    .setValue(settings.vaultKeyFile || "").onChange(async value => {
      settings.vaultKeyFile = value.trim();
      keyFile.setDesc(keyFileText(encryption));
      await save();
    }));
  keyFile.addButton(button => button.setButtonText(t("settings.encryption.createKeyFile")).onClick(async () => {
    try {
      await encryption.createKeyFile();
      new Notice(t("settings.encryption.keyFileCreated"), 10000);
    } catch (error) { new Notice(error.message, 10000); }
  }));
  el.createDiv({ cls: "llms-notice", text: t("settings.encryption.rotateNotice") });
}

module.exports = { ConfirmModal, PasswordModal, encryptionPanel, openUnlockModal };
