const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const mocks = { obsidian: createObsidianMock() };
const { REMEMBERED_KEY_ID, VaultEncryption, keyFileLocation, open, seal } = requireWithMocks("src/settings/vault-crypto", mocks);
const { matchingSecrets, persistableSettings, providerCredential } = requireWithMocks("src/settings/secrets", mocks);

// Low PBKDF2 cost keeps the tests fast; the plugin uses vault-crypto's ITERATIONS.
const ITERATIONS = 1000;

function vaultApp({ files = {}, secrets = null } = {}) {
  const fileMap = new Map(Object.entries(files));
  const app = {
    files: fileMap,
    vault: {
      configDir: ".obsidian",
      adapter: {
        exists: async file => fileMap.has(file) || [...fileMap.keys()].some(key => key.startsWith(`${file}/`)),
        read: async file => fileMap.get(file),
        write: async (file, data) => { fileMap.set(file, data); },
        mkdir: async () => {}
      }
    }
  };
  if (secrets) {
    const values = new Map(Object.entries(secrets));
    app.secrets = values;
    app.secretStorage = { getSecret: id => values.get(id) ?? null, setSecret: (id, value) => { values.set(id, value); },
      listSecrets: () => [...values.keys()] };
  }
  return app;
}

function freshSettings() {
  return {
    credentialOrder: ["vault", "obsidian", "environment"],
    modelProviders: [{ id: "p1", name: "P", url: "https://example.com/v1", secretName: "", vaultKey: "sk-one", credentialOrder: null },
      { id: "p2", name: "Q", url: "https://example.org/v1", secretName: "", vaultKey: "", credentialOrder: null }],
    chromaVaultToken: "chroma-token"
  };
}

// Saves like the plugin (seal, then strip) and loads like it (JSON round trip, then lock).
async function save(encryption) {
  await encryption.sealAll();
  return JSON.parse(JSON.stringify(persistableSettings(encryption.getSettings())));
}

function load(app, data, options = {}) {
  const settings = JSON.parse(JSON.stringify(data));
  for (const provider of settings.modelProviders) if (typeof provider.vaultKey !== "string") provider.vaultKey = "";
  if (typeof settings.chromaVaultToken !== "string") settings.chromaVaultToken = "";
  const encryption = new VaultEncryption(app, () => settings, { iterations: ITERATIONS, ...options });
  encryption.lock();
  return { settings, encryption };
}

test("sealed values open only with the same key and context", async () => {
  const app = vaultApp();
  const settings = freshSettings();
  const encryption = new VaultEncryption(app, () => settings, { iterations: ITERATIONS });
  await encryption.enable("hunter2");
  const sealed = await seal(encryption.key, "secret", "provider:p1");
  assert.equal(await open(encryption.key, sealed, "provider:p1"), "secret");
  await assert.rejects(open(encryption.key, sealed, "provider:p2"), "a ciphertext cannot be moved to another provider");
  await assert.rejects(new VaultEncryption(app, () => settings, { iterations: ITERATIONS }).unlockWithPassword("wrong"), /Wrong password/);
});

test("turning encryption on keeps keys out of data.json; locked keys fall through until unlocked", async () => {
  const app = vaultApp({ secrets: { "my-key": "from-keychain" } });
  const settings = freshSettings();
  settings.modelProviders[0].secretName = "my-key";
  const first = new VaultEncryption(app, () => settings, { iterations: ITERATIONS });
  await first.enable("hunter2");
  const data = await save(first);
  const text = JSON.stringify(data);
  assert.equal(text.includes("sk-one") || text.includes("chroma-token"), false);
  assert.match(data.modelProviders[0].vaultKeySealed, /^v1\./);
  assert.equal("vaultKey" in data.modelProviders[0] || "vaultKeySealed" in data.modelProviders[1], false);

  const { settings: loaded, encryption } = load(app, data);
  assert.equal(encryption.status, "locked");
  assert.deepEqual(providerCredential(app, loaded, loaded.modelProviders[0], "chat"),
    { source: "obsidian", value: "from-keychain", detail: "my-key" }, "locked vault keys fall through to the next source");
  assert.deepEqual(await save(encryption), data, "saving while locked keeps the ciphertext");

  await encryption.unlockWithPassword("hunter2");
  assert.equal(providerCredential(app, loaded, loaded.modelProviders[0], "chat").value, "sk-one");
  assert.equal(loaded.chromaVaultToken, "chroma-token");
  assert.deepEqual(await save(encryption), data, "unchanged keys are not re-encrypted");
  loaded.modelProviders[1].vaultKey = "sk-two";
  loaded.chromaVaultToken = "";
  const edited = await save(encryption);
  assert.equal(edited.modelProviders[0].vaultKeySealed, data.modelProviders[0].vaultKeySealed);
  assert.match(edited.modelProviders[1].vaultKeySealed, /^v1\./);
  assert.equal("chromaVaultTokenSealed" in edited, false, "a cleared key is removed");
});

test("a plaintext key saved while locked is kept, then sealed after unlocking", async () => {
  const app = vaultApp();
  const settings = freshSettings();
  const first = new VaultEncryption(app, () => settings, { iterations: ITERATIONS });
  await first.enable("hunter2");
  const data = await save(first);
  data.modelProviders[1].vaultKey = "migrated-while-locked";
  const { encryption } = load(app, data);
  assert.equal((await save(encryption)).modelProviders[1].vaultKey, "migrated-while-locked");
  await encryption.unlockWithPassword("hunter2");
  const sealed = await save(encryption);
  assert.equal("vaultKey" in sealed.modelProviders[1], false);
  assert.match(sealed.modelProviders[1].vaultKeySealed, /^v1\./);
});

test("changing the password replaces the remembered key; turning off restores plaintext", async () => {
  const app = vaultApp({ secrets: {} });
  const settings = freshSettings();
  const first = new VaultEncryption(app, () => settings, { iterations: ITERATIONS });
  await first.enable("old");
  await first.remember(true);
  const oldKey = app.secrets.get(REMEMBERED_KEY_ID);
  assert.ok(oldKey);
  assert.deepEqual(matchingSecrets(app, { name: "vaults", url: "https://vaults.example" }), [], "the remembered key is never suggested");
  const remembered = load(app, await save(first));
  assert.equal(await remembered.encryption.autoUnlock(), true);
  assert.equal(remembered.encryption.unlockedBy, "remembered");

  await remembered.encryption.changePassword("new");
  assert.notEqual(app.secrets.get(REMEMBERED_KEY_ID), oldKey);
  const data = await save(remembered.encryption);
  app.secrets.set(REMEMBERED_KEY_ID, oldKey);
  const stale = load(app, data);
  assert.equal(await stale.encryption.autoUnlock(), false, "a key remembered before the change is ignored");
  await assert.rejects(stale.encryption.unlockWithPassword("old"), /Wrong password/);
  await stale.encryption.unlockWithPassword("new");

  await stale.encryption.disable();
  const plain = await save(stale.encryption);
  assert.equal(plain.vaultEncryption, null);
  assert.equal(plain.modelProviders[0].vaultKey, "sk-one");
  assert.equal(JSON.stringify(plain).includes("Sealed"), false);
  assert.equal(app.secrets.get(REMEMBERED_KEY_ID), "");
});

test("password files unlock from the config folder or, on desktop, outside the vault", async () => {
  assert.deepEqual(keyFileLocation(".obsidian/llms.key", ".obsidian", false), { kind: "vault", path: ".obsidian/llms.key" });
  assert.equal(keyFileLocation("notes/llms.key", ".obsidian", true).error, "outsideConfig", "indexed vault files are refused");
  assert.equal(keyFileLocation(".obsidian/../llms.key", ".obsidian", true).error, "relativeSegments");
  assert.equal(keyFileLocation("/etc/llms.key", ".obsidian", false).error, "externalMobile");
  assert.equal(keyFileLocation("C:\\keys\\llms.key", ".obsidian", true).kind, "external");

  const app = vaultApp();
  const settings = { ...freshSettings(), vaultKeyFile: ".obsidian/llms.key" };
  const first = new VaultEncryption(app, () => settings, { iterations: ITERATIONS });
  const password = await first.createKeyFile();
  await assert.rejects(first.createKeyFile(), /already exists/);
  assert.equal(await first.readKeyFile(), password);
  await first.enable(await first.readKeyFile());
  const { encryption } = load(app, await save(first));
  assert.equal(await encryption.autoUnlock(), true);
  assert.equal(encryption.unlockedBy, "file");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llms-key-"));
  try {
    const external = path.join(dir, "nested", "llms.key");
    settings.vaultKeyFile = external;
    const desktop = new VaultEncryption(app, () => settings, { iterations: ITERATIONS, desktop: true });
    const created = await desktop.createKeyFile();
    assert.equal(fs.readFileSync(external, "utf8").trim(), created);
    assert.equal(await desktop.readKeyFile(), created);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the plugin starts locked, unlocks from the password file and saves only ciphertext", async () => {
  const { LLMPlugin, mockVault } = require("../../test-support/plugin-harness");
  const app = vaultApp();
  const settings = { ...freshSettings(), vaultKeyFile: ".obsidian/llms.key",
    chatSelection: { providerId: "p1", model: "m" }, embeddingSelection: { providerId: "p1", model: "e" } };
  Object.assign(settings.modelProviders[0], { type: "openai", chatModels: ["m"], embeddingModels: ["e"] });
  // Full cost: the plugin refuses configurations below its minimum iteration count.
  const first = new VaultEncryption(app, () => settings);
  await first.enable(await first.createKeyFile());
  const data = await save(first);

  const plugin = new LLMPlugin();
  const vault = mockVault();
  await vault.adapter.write(".obsidian/llms.key", app.files.get(".obsidian/llms.key"));
  plugin.app = { vault };
  let saved = null;
  plugin.loadData = async () => ({ ...data, useRetrieval: false });
  plugin.saveData = async value => { saved = JSON.parse(JSON.stringify(value)); };
  Object.assign(plugin, { registerView() {}, addSettingTab() {}, addRibbonIcon() {}, addCommand() {}, registerEvent() {} });
  await plugin.onload();
  assert.equal(plugin.vaultEncryption.status, "locked");
  assert.equal(plugin.settings.chatKey, "", "no key is used while locked");
  assert.equal(await plugin.unlockVaultKeys(), true);
  assert.equal(plugin.settings.chatKey, "sk-one");
  assert.equal(JSON.stringify(saved).includes("sk-one"), false);
  assert.equal(saved.modelProviders[0].vaultKeySealed, data.modelProviders[0].vaultKeySealed);
});

test("vaultId salts key derivation and binds exported key files to their vault", async () => {
  const { KEY_FILE_PREFIX, effectiveSalt } = requireWithMocks("src/settings/vault-crypto", mocks);
  const app = vaultApp();
  const settingsA = { ...freshSettings(), vaultKeyFile: ".obsidian/llms.key" };
  const encA = new VaultEncryption(app, () => settingsA, { iterations: ITERATIONS });
  await encA.enable("shared-password");
  const vaultIdA = settingsA.vaultEncryption.vaultId;
  assert.ok(vaultIdA, "enabling encryption assigns a unique vaultId");

  // Same password and identical random salt with a different vaultId derive a different salt/key.
  const settingsB = { ...freshSettings(), vaultKeyFile: ".obsidian/llms.key" };
  const encB = new VaultEncryption(app, () => settingsB, { iterations: ITERATIONS });
  await encB.enable("shared-password");
  const vaultIdB = settingsB.vaultEncryption.vaultId;
  assert.notEqual(vaultIdB, vaultIdA);
  const saltBytes = new Uint8Array(16).fill(7);
  assert.notDeepEqual(await effectiveSalt(saltBytes, vaultIdA), await effectiveSalt(saltBytes, vaultIdB));
  settingsB.vaultEncryption.salt = settingsA.vaultEncryption.salt;
  settingsB.vaultEncryption.check = settingsA.vaultEncryption.check;
  await assert.rejects(encB.unlockWithPassword("shared-password"), /Wrong password/);

  // Exported key file unlocks vault A via autoUnlock and verifies cleanly.
  const written = await encA.writeKeyFile();
  assert.ok(written.startsWith(`${KEY_FILE_PREFIX}${vaultIdA}:`));
  assert.deepEqual(await encA.verifyKeyFile(), { ok: true, kind: "key" });
  const dataA = await save(encA);
  const reloadedA = load(app, dataA);
  assert.equal(await reloadedA.encryption.autoUnlock(), true);
  assert.equal(reloadedA.encryption.unlockedBy, "file");
  await reloadedA.encryption.changePassword("new-password");
  assert.equal(reloadedA.settings.vaultEncryption.vaultId, vaultIdA, "changing password preserves vaultId");
  assert.deepEqual(await reloadedA.encryption.verifyKeyFile(), { ok: false, reason: "mismatch" });

  // A key file from vault A is rejected for vault C; autoUnlock falls back so the password can unlock.
  const settingsC = { ...freshSettings(), vaultKeyFile: ".obsidian/llms.key" };
  const encC = new VaultEncryption(app, () => settingsC, { iterations: ITERATIONS });
  await encC.enable("vault-c-pass");
  const reloadedC = load(app, await save(encC));
  assert.deepEqual(await reloadedC.encryption.verifyKeyFile(), { ok: false, reason: "wrongVault" });
  assert.equal(await reloadedC.encryption.autoUnlock(), false);
  await assert.rejects(reloadedC.encryption.unlockWithKeyFile(written), /different vault/);
  await reloadedC.encryption.unlockWithPassword("vault-c-pass");
  assert.equal(reloadedC.encryption.status, "unlocked");

  // Legacy configs without vaultId still unlock using raw salt.
  const legacySettings = { ...freshSettings() };
  const legacy = new VaultEncryption(vaultApp(), () => legacySettings, { iterations: ITERATIONS });
  await legacy.enable("legacy-pass");
  delete legacySettings.vaultEncryption.vaultId;
  assert.deepEqual(await effectiveSalt(saltBytes, ""), saltBytes);
});

test("writeKeyFile atomically overwrites external files with 0600 mode and cleans up temp files on failure", async () => {
  const app = vaultApp();
  const dir = path.join(process.cwd(), `.llms-key-test-${crypto.randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const external = path.join(dir, "llms.key");
    fs.writeFileSync(external, "old-content\n", { encoding: "utf8", mode: 0o644 });
    fs.chmodSync(external, 0o644);
    const settings = { ...freshSettings(), vaultKeyFile: external };
    const encryption = new VaultEncryption(app, () => settings, { iterations: ITERATIONS, desktop: true });
    await encryption.enable("hunter2");

    const written = await encryption.writeKeyFile();
    assert.equal(fs.readFileSync(external, "utf8").trim(), written);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(external).mode & 0o777, 0o600);
    }
    assert.deepEqual(fs.readdirSync(dir), ["llms.key"], "sibling temp file is removed after rename");

    const targetDir = path.join(dir, "as-dir");
    fs.mkdirSync(targetDir);
    settings.vaultKeyFile = targetDir;
    await assert.rejects(encryption.writeKeyFile());
    assert.deepEqual(fs.readdirSync(dir).sort(), ["as-dir", "llms.key"], "failed rename cleans up temp file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("changePassword and enable roll back state on key file, Keychain, or save failure", async () => {
  const createEl = () => ({
    setText() {},
    empty() {},
    show() {},
    hide() {},
    addClass() {},
    createEl() { return createEl(); },
    createDiv() { return createEl(); },
    addEventListener() {},
    focus() {}
  });
  class MockSetting {
    constructor() { this.buttons = []; this.inputs = []; MockSetting.instances.push(this); }
    setName(name) { this.name = name; return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    addDropdown(cb) { cb({ addOption() { return this; }, setValue() { return this; }, onChange() { return this; } }); return this; }
    addToggle(cb) { cb({ setValue() { return this; }, onChange() { return this; } }); return this; }
    addText(cb) {
      const input = { value: "", inputEl: createEl(), setPlaceholder() { return this; }, setValue(v) { this.value = v; return this; }, getValue() { return this.value; }, onChange() { return this; } };
      this.inputs.push(input);
      cb(input);
      return this;
    }
    addButton(cb) {
      const button = { setButtonText(text) { this.text = text; return this; }, setCta() { return this; }, setWarning() { return this; }, onClick(fn) { this.click = fn; return this; } };
      this.buttons.push(button);
      cb(button);
      return this;
    }
  }
  MockSetting.instances = [];
  class MockModal {
    constructor(app) { this.app = app; this.contentEl = createEl(); this.titleEl = createEl(); this.modalEl = createEl(); }
    open() { MockModal.current = this; this.onOpen(); }
    close() { this.onClose?.(); }
  }
  const panelMocks = { obsidian: createObsidianMock({ Setting: MockSetting, Modal: MockModal }) };
  const { encryptionPanel } = requireWithMocks("src/settings/encryption-panel", panelMocks);

  // changePassword rolls back internally when secretStorage.setSecret throws.
  const app = vaultApp({ secrets: {} });
  const settings = { ...freshSettings(), vaultKeyFile: ".obsidian/llms.key" };
  const encryption = new VaultEncryption(app, () => settings, { iterations: ITERATIONS });
  await encryption.enable("old");
  await encryption.remember(true);
  const sealedBefore = await save(encryption);
  const oldConfig = { ...settings.vaultEncryption };
  const oldKey = encryption.key;
  const oldRemembered = app.secrets.get(REMEMBERED_KEY_ID);
  const oldCache = new Map(encryption.sealedCache);
  const originalSetSecret = app.secretStorage.setSecret;
  app.secretStorage.setSecret = () => { throw new Error("keychain locked"); };
  await assert.rejects(encryption.changePassword("new"), /keychain locked/);
  app.secretStorage.setSecret = originalSetSecret;
  assert.deepEqual(settings.vaultEncryption, oldConfig);
  assert.equal(encryption.key, oldKey);
  assert.equal(app.secrets.get(REMEMBERED_KEY_ID), oldRemembered);
  assert.deepEqual(encryption.sealedCache, oldCache);

  // changePassword modal rolls back memory, vaultEncryption, sealed fields, and Keychain when saveSettings fails.
  const plugin = {
    app,
    settings,
    vaultEncryption: encryption,
    saveSettings: async () => {
      await encryption.sealAll();
      throw new Error("disk full");
    }
  };
  MockSetting.instances = [];
  encryptionPanel(createEl(), plugin, () => {});
  const changeBtn = MockSetting.instances.flatMap(s => s.buttons).find(b => b.text === "Change");
  changeBtn.click();
  const changeModal = MockModal.current;
  await assert.rejects(changeModal.onSubmit("new-pass", { saveKeyFile: false }), /disk full/);
  assert.deepEqual(settings.vaultEncryption, oldConfig);
  assert.equal(encryption.key, oldKey);
  assert.equal(app.secrets.get(REMEMBERED_KEY_ID), oldRemembered);
  assert.deepEqual(encryption.sealedCache, oldCache);
  assert.equal(settings.modelProviders[0].vaultKeySealed, sealedBefore.modelProviders[0].vaultKeySealed);

  // changePassword modal also rolls back when writeKeyFile fails.
  const origWriteKeyFile = encryption.writeKeyFile.bind(encryption);
  encryption.writeKeyFile = async () => { throw new Error("cannot write key file"); };
  await assert.rejects(changeModal.onSubmit("new-pass-2", { saveKeyFile: true }), /cannot write key file/);
  encryption.writeKeyFile = origWriteKeyFile;
  assert.deepEqual(settings.vaultEncryption, oldConfig);
  assert.equal(encryption.key, oldKey);
  assert.equal(app.secrets.get(REMEMBERED_KEY_ID), oldRemembered);
  assert.deepEqual(encryption.sealedCache, oldCache);

  // enable modal leaves encryption off when writeKeyFile or saveSettings fails.
  const offSettings = { ...freshSettings(), vaultKeyFile: ".obsidian/llms.key" };
  const offApp = vaultApp();
  const offEnc = new VaultEncryption(offApp, () => offSettings, { iterations: ITERATIONS });
  const offPlugin = {
    app: offApp,
    settings: offSettings,
    vaultEncryption: offEnc,
    saveSettings: async () => {
      await offEnc.sealAll();
      throw new Error("save failed");
    }
  };
  MockSetting.instances = [];
  encryptionPanel(createEl(), offPlugin, () => {});
  const turnOnBtn = MockSetting.instances.flatMap(s => s.buttons).find(b => b.text === "Turn on");
  turnOnBtn.click();
  const enableModal = MockModal.current;
  await assert.rejects(enableModal.onSubmit("first-pass", { saveKeyFile: false }), /save failed/);
  assert.equal(offEnc.status, "off");
  assert.equal(offEnc.key, null);
  assert.equal(offSettings.vaultEncryption, undefined);
  assert.equal(offSettings.modelProviders[0].vaultKeySealed, undefined);
  assert.equal(offEnc.sealedCache.size, 0);
});

test("openUnlockModal records unlock source as file for key file button and password for typed input", async () => {
  const createEl = () => ({
    setText() {},
    empty() {},
    show() {},
    hide() {},
    addClass() {},
    createEl() { return createEl(); },
    createDiv() { return createEl(); },
    addEventListener() {},
    focus() {}
  });
  class MockSetting {
    constructor() { this.buttons = []; this.inputs = []; MockSetting.instances.push(this); }
    setName() { return this; }
    setDesc() { return this; }
    addText(cb) {
      const input = { value: "", inputEl: createEl(), getValue() { return this.value; } };
      this.inputs.push(input);
      cb(input);
      return this;
    }
    addButton(cb) {
      const button = { setButtonText(text) { this.text = text; return this; }, setCta() { return this; }, onClick(fn) { this.click = fn; return this; } };
      this.buttons.push(button);
      cb(button);
      return this;
    }
  }
  MockSetting.instances = [];
  class MockModal {
    constructor(app) { this.app = app; this.contentEl = createEl(); this.titleEl = createEl(); this.modalEl = createEl(); }
    open() { MockModal.current = this; this.onOpen(); }
    close() { this.onClose?.(); }
  }
  const panelPath = path.resolve("src/settings/encryption-panel.js");
  const savedPanel = require.cache[panelPath];
  delete require.cache[panelPath];
  try {
    const panelMocks = { obsidian: createObsidianMock({ Setting: MockSetting, Modal: MockModal }) };
    const { openUnlockModal } = requireWithMocks("src/settings/encryption-panel", panelMocks);

    const sources = [];
    const app = vaultApp({ files: { ".obsidian/llms.key": "secret-pass\n" } });
    const settings = { ...freshSettings(), vaultKeyFile: ".obsidian/llms.key" };
    const encryption = new VaultEncryption(app, () => settings, { iterations: ITERATIONS });
    await encryption.enable("secret-pass");
    await save(encryption);
    encryption.lock();
    const origUnlock = encryption.unlockWithKeyFile.bind(encryption);
    encryption.unlockWithKeyFile = async (value, source) => {
      sources.push(source);
      return origUnlock(value, source);
    };
    const plugin = { app, settings, vaultEncryption: encryption, vaultKeysUnlocked: async () => {} };

    MockSetting.instances = [];
    openUnlockModal(plugin);
    const useFileBtn = MockSetting.instances.flatMap(s => s.buttons).find(b => b.text === "Use password file");
    await useFileBtn.click();
    assert.equal(encryption.unlockedBy, "file");

    encryption.lock();
    MockSetting.instances = [];
    openUnlockModal(plugin);
    const passwordInput = MockSetting.instances.flatMap(s => s.inputs)[0];
    passwordInput.value = "secret-pass";
    const unlockBtn = MockSetting.instances.flatMap(s => s.buttons).find(b => b.text === "Unlock");
    await unlockBtn.click();
    assert.equal(encryption.unlockedBy, "password");
    assert.deepEqual(sources, ["file", "password"]);
  } finally {
    if (savedPanel) require.cache[panelPath] = savedPanel;
    else delete require.cache[panelPath];
  }
});
