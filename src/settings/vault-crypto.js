// Optional encryption of vault keys (provider keys and the ChromaDB token saved in data.json).
// With encryption on, data.json holds only AES-256-GCM ciphertexts (`vaultKeySealed`, `chromaVaultTokenSealed`) and
// the key-derivation parameters (`vaultEncryption`). The key is derived from a password with PBKDF2-SHA256 and never
// saved, except on this device in Obsidian's Keychain when the user chooses to remember it. The password comes from
// a password file (inside the vault's config folder, which Obsidian does not index, or outside the vault on
// desktop) or is typed in. While locked, vault keys read as empty, so the next ranked credential source is used.
// Web Crypto is used so that it works on mobile too.
const { REMEMBERED_KEY_ID, secureStorageAvailable } = require("./secrets");
const { t } = require("../shared/i18n");

const VERSION = 1;
const ITERATIONS = 600000;
const MIN_ITERATIONS = 100000;
const MAX_ITERATIONS = 10000000;
const CHECK_TEXT = "llms-for-vaults";
const CHECK_CONTEXT = "check";
const KEY_FILE_PREFIX = "llms-key-v1:";
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|[\\/]|~[\\/])/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function subtle() {
  const api = globalThis.crypto?.subtle;
  if (!api) throw new Error(t("settings.encryption.error.noWebCrypto"));
  return api;
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text) {
  const binary = atob(String(text));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function randomBytes(length) {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

// A strong random password for a new password file.
function generatePassword() {
  return toBase64(randomBytes(32)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function generateVaultId() {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return toBase64(randomBytes(16)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

// Binds the PBKDF2 salt to the vault's unique ID so identical passwords and salts still yield distinct keys per vault.
async function effectiveSalt(salt, vaultId) {
  if (!vaultId) return salt;
  const separator = encoder.encode(`:${vaultId}`);
  const combined = new Uint8Array(salt.length + separator.length);
  combined.set(salt, 0);
  combined.set(separator, salt.length);
  return new Uint8Array(await subtle().digest("SHA-256", combined));
}

function formatKeyFile(rawKey, vaultId) {
  const encoded = toBase64(rawKey);
  return vaultId ? `${KEY_FILE_PREFIX}${vaultId}:${encoded}` : `${KEY_FILE_PREFIX}${encoded}`;
}

function parseKeyFile(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed.startsWith(KEY_FILE_PREFIX)) return { kind: "password", value: trimmed };
  const body = trimmed.slice(KEY_FILE_PREFIX.length);
  const colon = body.lastIndexOf(":");
  if (colon === -1) return { kind: "key", vaultId: "", value: body };
  return { kind: "key", vaultId: body.slice(0, colon), value: body.slice(colon + 1) };
}

async function deriveKey(password, salt, iterations, vaultId = "") {
  const boundSalt = await effectiveSalt(salt, vaultId);
  const material = await subtle().importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveKey"]);
  return subtle().deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: boundSalt, iterations }, material,
    { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
}

// `context` names the field a value belongs to (as authenticated data), so ciphertexts cannot be swapped between
// providers.
async function seal(key, plaintext, context) {
  const iv = randomBytes(12);
  const ciphertext = await subtle().encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(context) }, key,
    encoder.encode(plaintext));
  return `v${VERSION}.${toBase64(iv)}.${toBase64(ciphertext)}`;
}

async function open(key, sealed, context) {
  const [version, iv, ciphertext] = String(sealed).split(".");
  if (version !== `v${VERSION}` || !iv || !ciphertext) throw new Error(t("settings.encryption.error.unsupportedValue"));
  const plaintext = await subtle().decrypt({ name: "AES-GCM", iv: fromBase64(iv), additionalData: encoder.encode(context) },
    key, fromBase64(ciphertext));
  return decoder.decode(plaintext);
}

// Every vault key in the settings: the plaintext field (memory only while encrypted), its ciphertext field and the
// context the ciphertext is bound to.
function vaultFields(settings) {
  const fields = (settings.modelProviders || []).map(provider =>
    ({ holder: provider, field: "vaultKey", sealedField: "vaultKeySealed", context: `provider:${provider.id}` }));
  fields.push({ holder: settings, field: "chromaVaultToken", sealedField: "chromaVaultTokenSealed", context: "chroma" });
  return fields;
}

function validConfig(config, minIterations) {
  return Boolean(config && typeof config === "object" && config.version === VERSION && typeof config.salt === "string" &&
    typeof config.check === "string" && Number.isInteger(config.iterations) &&
    config.iterations >= minIterations && config.iterations <= MAX_ITERATIONS);
}

// Classifies a password-file path: "vault" (relative, inside the config folder), "external" (absolute, desktop
// only) or an error message key. Files elsewhere in the vault are refused: Obsidian indexes them, so search,
// indexing and the vault tools could read the password.
function keyFileLocation(path, configDir, desktop) {
  const value = String(path || "").trim();
  if (!value) return { kind: "none" };
  if (ABSOLUTE_PATH.test(value)) return desktop ? { kind: "external", path: value } : { kind: "error", error: "externalMobile" };
  const normalized = value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
  const parts = normalized.split("/");
  if (parts.some(part => part === ".." || part === ".")) return { kind: "error", error: "relativeSegments" };
  if (!configDir || parts.length < 2 || parts[0] !== configDir) return { kind: "error", error: "outsideConfig" };
  return { kind: "vault", path: normalized };
}

function keyFileError(code) {
  if (code === "externalMobile") return t("settings.encryption.error.externalMobile");
  if (code === "relativeSegments") return t("settings.encryption.error.relativeSegments");
  return t("settings.encryption.error.outsideConfig");
}

class VaultEncryption {
  // `getSettings` returns the live settings. `options.iterations` lowers PBKDF2 cost for tests only.
  constructor(app, getSettings, { desktop = false, iterations = ITERATIONS } = {}) {
    this.app = app;
    this.getSettings = getSettings;
    this.desktop = desktop;
    this.iterations = iterations;
    this.minIterations = Math.min(MIN_ITERATIONS, iterations);
    this.key = null;
    this.unlockedBy = "";
    // context -> { plain, sealed }: values already sealed under the current key, so unchanged keys keep their
    // ciphertext (and data.json does not change on every save).
    this.sealedCache = new Map();
    // Contexts whose ciphertext could not be decrypted; kept as they are until the user enters a new value.
    this.unreadable = new Set();
  }

  get enabled() { return Boolean(this.getSettings().vaultEncryption); }
  get locked() { return this.enabled && !this.key; }
  get status() { return !this.enabled ? "off" : this.key ? "unlocked" : "locked"; }

  config() {
    const config = this.getSettings().vaultEncryption;
    if (!validConfig(config, this.minIterations)) throw new Error(t("settings.encryption.error.invalidConfig"));
    return config;
  }

  // Blanks every vault key that only exists as ciphertext, so locked keys are never used. Call after loading.
  lock() {
    this.key = null;
    this.unlockedBy = "";
    this.sealedCache.clear();
    this.unreadable.clear();
    if (!this.enabled) return;
    for (const { holder, field, sealedField } of vaultFields(this.getSettings())) {
      if (typeof holder[sealedField] !== "string") holder[sealedField] = "";
      if (holder[sealedField]) holder[field] = "";
    }
  }

  async keyFromPassword(password, config = this.config()) {
    if (!password) throw new Error(t("settings.encryption.error.enterPassword"));
    return deriveKey(password, fromBase64(config.salt), config.iterations, config.vaultId || "");
  }

  async verify(key, config = this.config()) {
    try { return await open(key, config.check, CHECK_CONTEXT) === CHECK_TEXT; }
    catch { return false; }
  }

  // Decrypts every vault key with `key`. Returns the number of values that could not be decrypted.
  async unlockWithKey(key, source) {
    if (!(await this.verify(key))) throw new Error(t("settings.encryption.error.wrongPassword"));
    this.key = key;
    this.unlockedBy = source;
    this.sealedCache.clear();
    this.unreadable.clear();
    for (const { holder, field, sealedField, context } of vaultFields(this.getSettings())) {
      const sealed = holder[sealedField];
      if (!sealed) continue;
      try {
        holder[field] = await open(key, sealed, context);
        this.sealedCache.set(context, { plain: holder[field], sealed });
      } catch {
        holder[field] = "";
        this.unreadable.add(context);
      }
    }
    return this.unreadable.size;
  }

  async unlockWithPassword(password, source = "password") {
    return this.unlockWithKey(await this.keyFromPassword(password), source);
  }

  // Unlocks from a key file holding either the exported raw key (`llms-key-v1:...`) or the plain password.
  async unlockWithKeyFile(text, source = "file") {
    const parsed = parseKeyFile(text);
    if (!parsed.value) throw new Error(t("settings.encryption.error.keyFileMissing"));
    if (parsed.kind === "key") {
      const config = this.config();
      if (parsed.vaultId && config.vaultId && parsed.vaultId !== config.vaultId) {
        throw new Error(t("settings.encryption.error.wrongVaultKeyFile"));
      }
      const key = await subtle().importKey("raw", fromBase64(parsed.value), "AES-GCM", true, ["encrypt", "decrypt"]);
      return this.unlockWithKey(key, source);
    }
    return this.unlockWithPassword(parsed.value, source);
  }

  // Tries the remembered key, then the password/key file. Returns true when unlocked.
  async autoUnlock() {
    if (!this.locked) return this.enabled;
    const remembered = this.rememberedKey();
    if (remembered) {
      try {
        const key = await subtle().importKey("raw", fromBase64(remembered), "AES-GCM", true, ["encrypt", "decrypt"]);
        await this.unlockWithKey(key, "remembered");
        return true;
      } catch { /* A key remembered before a password change no longer applies. */ }
    }
    const content = await this.readKeyFile().catch(() => "");
    if (content) {
      try {
        await this.unlockWithKeyFile(content, "file");
        return true;
      } catch { /* A key file that does not match is ignored; the user is asked for the password instead. */ }
    }
    return false;
  }

  // Turns encryption on. Plaintext vault keys stay in memory and are sealed by the next save.
  async enable(password) {
    if (this.enabled) throw new Error(t("settings.encryption.error.alreadyOn"));
    if (!password) throw new Error(t("settings.encryption.error.enterPassword"));
    const salt = randomBytes(16);
    const vaultId = generateVaultId();
    const key = await deriveKey(password, salt, this.iterations, vaultId);
    this.getSettings().vaultEncryption = { version: VERSION, kdf: "PBKDF2-SHA256", iterations: this.iterations,
      vaultId, salt: toBase64(salt), check: await seal(key, CHECK_TEXT, CHECK_CONTEXT) };
    this.key = key;
    this.unlockedBy = "password";
    this.sealedCache.clear();
    this.unreadable.clear();
  }

  // Captures encryption state so multi-step changes (password rotation, key file write, save) can roll back cleanly.
  snapshot() {
    const settings = this.getSettings();
    const hasVaultEncryption = Object.hasOwn(settings, "vaultEncryption");
    return {
      hasVaultEncryption,
      vaultEncryption: settings.vaultEncryption ? { ...settings.vaultEncryption } : settings.vaultEncryption,
      key: this.key,
      unlockedBy: this.unlockedBy,
      sealedCache: new Map([...this.sealedCache.entries()].map(([context, entry]) => [context, { ...entry }])),
      unreadable: new Set(this.unreadable),
      sealedFields: vaultFields(settings).map(({ holder, sealedField }) => ({ holder, sealedField, value: holder[sealedField] })),
      rememberedKey: this.rememberedKey()
    };
  }

  restore(snapshot) {
    const settings = this.getSettings();
    if (snapshot.hasVaultEncryption) {
      settings.vaultEncryption = snapshot.vaultEncryption ? { ...snapshot.vaultEncryption } : snapshot.vaultEncryption;
    } else {
      delete settings.vaultEncryption;
    }
    this.key = snapshot.key;
    this.unlockedBy = snapshot.unlockedBy;
    this.sealedCache = new Map([...snapshot.sealedCache.entries()].map(([context, entry]) => [context, { ...entry }]));
    this.unreadable = new Set(snapshot.unreadable);
    for (const { holder, sealedField, value } of snapshot.sealedFields) {
      if (value === undefined) delete holder[sealedField];
      else holder[sealedField] = value;
    }
    if (secureStorageAvailable(this.app) && this.rememberedKey() !== snapshot.rememberedKey) {
      try { this.app.secretStorage.setSecret(REMEMBERED_KEY_ID, snapshot.rememberedKey); }
      catch { /* Best-effort rollback when secret storage is unavailable. */ }
    }
  }

  // Re-encrypts everything under a new password while keeping the vault's unique ID. The old remembered key is
  // replaced if one was remembered.
  async changePassword(password) {
    if (!this.key) throw new Error(t("settings.encryption.error.unlockFirst"));
    if (!password) throw new Error(t("settings.encryption.error.enterPassword"));
    const previous = this.snapshot();
    const remembered = Boolean(previous.rememberedKey);
    const vaultId = previous.vaultEncryption?.vaultId || generateVaultId();
    const salt = randomBytes(16);
    const key = await deriveKey(password, salt, this.iterations, vaultId);
    this.getSettings().vaultEncryption = { version: VERSION, kdf: "PBKDF2-SHA256", iterations: this.iterations,
      vaultId, salt: toBase64(salt), check: await seal(key, CHECK_TEXT, CHECK_CONTEXT) };
    this.key = key;
    this.sealedCache.clear();
    try {
      if (remembered) await this.remember(true);
    } catch (error) {
      this.restore(previous);
      throw error;
    }
  }

  // Turns encryption off: vault keys are saved as plaintext again by the next save.
  async disable() {
    if (!this.key) throw new Error(t("settings.encryption.error.unlockFirst"));
    await this.remember(false);
    const settings = this.getSettings();
    settings.vaultEncryption = null;
    for (const { holder, sealedField } of vaultFields(settings)) holder[sealedField] = "";
    this.key = null;
    this.unlockedBy = "";
    this.sealedCache.clear();
    this.unreadable.clear();
  }

  // Updates the ciphertext fields from the plaintext ones. Call before every save. While locked nothing changes.
  async sealAll() {
    if (!this.enabled || !this.key) return;
    for (const { holder, field, sealedField, context } of vaultFields(this.getSettings())) {
      const plain = typeof holder[field] === "string" ? holder[field] : "";
      if (!plain) {
        if (!this.unreadable.has(context)) holder[sealedField] = "";
        continue;
      }
      const cached = this.sealedCache.get(context);
      if (cached && cached.plain === plain && cached.sealed === holder[sealedField]) continue;
      holder[sealedField] = await seal(this.key, plain, context);
      this.sealedCache.set(context, { plain, sealed: holder[sealedField] });
      this.unreadable.delete(context);
    }
  }

  // Remembering keeps the derived key in Obsidian's Keychain for this vault on this device.
  rememberedKey() {
    if (!secureStorageAvailable(this.app)) return "";
    try { return this.app.secretStorage.getSecret(REMEMBERED_KEY_ID) || ""; }
    catch { return ""; }
  }

  isRemembered() { return Boolean(this.rememberedKey()); }

  async remember(on) {
    if (!secureStorageAvailable(this.app)) {
      if (on) throw new Error(t("settings.encryption.error.noSecretStorage"));
      return;
    }
    if (on) {
      if (!this.key) throw new Error(t("settings.encryption.error.unlockFirst"));
      this.app.secretStorage.setSecret(REMEMBERED_KEY_ID, toBase64(await subtle().exportKey("raw", this.key)));
    } else if (this.rememberedKey()) {
      this.app.secretStorage.setSecret(REMEMBERED_KEY_ID, "");
    }
  }

  keyFileLocation() {
    return keyFileLocation(this.getSettings().vaultKeyFile, this.app?.vault?.configDir, this.desktop);
  }

  // The password in the password file, or "" when there is none. Throws when the path is invalid.
  async readKeyFile() {
    const location = this.keyFileLocation();
    if (location.kind === "none") return "";
    if (location.kind === "error") throw new Error(keyFileError(location.error));
    let text;
    if (location.kind === "vault") {
      const adapter = this.app.vault.adapter;
      if (!(await adapter.exists(location.path))) return "";
      text = await adapter.read(location.path);
    } else {
      const fs = require("node:fs");
      const file = expandHome(location.path);
      if (!fs.existsSync(file)) return "";
      text = await fs.promises.readFile(file, "utf8");
    }
    return String(text).trim();
  }

  async keyFileExists() {
    const location = this.keyFileLocation();
    if (location.kind === "vault") return this.app.vault.adapter.exists(location.path);
    if (location.kind === "external") return require("node:fs").existsSync(expandHome(location.path));
    return false;
  }

  // Checks whether the configured key file exists and matches the current vault encryption configuration.
  // Never modifies the file or unlocked state.
  async verifyKeyFile() {
    const location = this.keyFileLocation();
    if (location.kind === "none") return { ok: false, reason: "noPath" };
    if (location.kind === "error") return { ok: false, reason: location.error };
    const content = await this.readKeyFile();
    if (!content) return { ok: false, reason: "missing" };
    const parsed = parseKeyFile(content);
    if (!parsed.value) return { ok: false, reason: "missing" };
    const config = this.config();
    if (parsed.kind === "key") {
      if (parsed.vaultId && config.vaultId && parsed.vaultId !== config.vaultId) {
        return { ok: false, reason: "wrongVault" };
      }
      try {
        const key = await subtle().importKey("raw", fromBase64(parsed.value), "AES-GCM", true, ["encrypt", "decrypt"]);
        return (await this.verify(key, config)) ? { ok: true, kind: "key" } : { ok: false, reason: "mismatch" };
      } catch { return { ok: false, reason: "mismatch" }; }
    }
    try {
      const key = await this.keyFromPassword(parsed.value, config);
      return (await this.verify(key, config)) ? { ok: true, kind: "password" } : { ok: false, reason: "mismatch" };
    } catch { return { ok: false, reason: "mismatch" }; }
  }

  // Writes the current derived encryption key (bound to this vault's ID) to the configured key file, overwriting
  // any previous file so it stays in sync with the password.
  async writeKeyFile() {
    if (!this.key) throw new Error(t("settings.encryption.error.unlockFirst"));
    const location = this.keyFileLocation();
    if (location.kind === "none") throw new Error(t("settings.encryption.error.noKeyFilePath"));
    if (location.kind === "error") throw new Error(keyFileError(location.error));
    const raw = await subtle().exportKey("raw", this.key);
    const content = `${formatKeyFile(raw, this.getSettings().vaultEncryption?.vaultId || "")}\n`;
    if (location.kind === "vault") {
      const adapter = this.app.vault.adapter;
      const folder = location.path.slice(0, location.path.lastIndexOf("/"));
      if (folder && !(await adapter.exists(folder))) await adapter.mkdir(folder);
      await adapter.write(location.path, content);
    } else {
      const fs = require("node:fs");
      const path = require("node:path");
      const file = expandHome(location.path);
      const dir = path.dirname(file);
      await fs.promises.mkdir(dir, { recursive: true });
      const temp = path.join(dir, `.${path.basename(file)}.${generateVaultId()}.tmp`);
      let handle;
      let tempCreated = false;
      try {
        handle = await fs.promises.open(temp, "wx", 0o600);
        tempCreated = true;
        await handle.writeFile(content, { encoding: "utf8" });
        try { await handle.chmod(0o600); }
        catch (error) {
          if (process.platform !== "win32" && error?.code !== "ENOTSUP" && error?.code !== "ENOSYS") throw error;
        }
        await handle.close();
        handle = null;
        await fs.promises.rename(temp, file);
      } catch (error) {
        if (handle) await handle.close().catch(() => {});
        if (tempCreated) await fs.promises.unlink(temp).catch(() => {});
        throw error;
      }
    }
    return content.trim();
  }

  // Writes a new random password to the password file. Never overwrites an existing file.
  async createKeyFile() {
    const location = this.keyFileLocation();
    if (location.kind === "none") throw new Error(t("settings.encryption.error.noKeyFilePath"));
    if (location.kind === "error") throw new Error(keyFileError(location.error));
    if (await this.keyFileExists()) throw new Error(t("settings.encryption.error.keyFileExists"));
    const password = generatePassword();
    if (location.kind === "vault") {
      const adapter = this.app.vault.adapter;
      const folder = location.path.slice(0, location.path.lastIndexOf("/"));
      if (folder && !(await adapter.exists(folder))) await adapter.mkdir(folder);
      await adapter.write(location.path, `${password}\n`);
    } else {
      const fs = require("node:fs");
      const path = require("node:path");
      const file = expandHome(location.path);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, `${password}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    }
    return password;
  }
}

function expandHome(file) {
  return /^~[\\/]/.test(file) ? require("node:path").join(require("node:os").homedir(), file.slice(2)) : file;
}

module.exports = { ITERATIONS, KEY_FILE_PREFIX, REMEMBERED_KEY_ID, VaultEncryption, effectiveSalt, formatKeyFile,
  generatePassword, keyFileError, keyFileLocation, open, parseKeyFile, seal, vaultFields };
