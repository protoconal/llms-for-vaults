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

async function deriveKey(password, salt, iterations) {
  const material = await subtle().importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveKey"]);
  return subtle().deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, material,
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
    return deriveKey(password, fromBase64(config.salt), config.iterations);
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

  // Tries the remembered key, then the password file. Returns true when unlocked.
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
    const password = await this.readKeyFile().catch(() => "");
    if (password) {
      try {
        await this.unlockWithPassword(password, "file");
        return true;
      } catch { /* A password file that does not match is ignored; the user is asked instead. */ }
    }
    return false;
  }

  // Turns encryption on. Plaintext vault keys stay in memory and are sealed by the next save.
  async enable(password) {
    if (this.enabled) throw new Error(t("settings.encryption.error.alreadyOn"));
    if (!password) throw new Error(t("settings.encryption.error.enterPassword"));
    const salt = randomBytes(16);
    const key = await deriveKey(password, salt, this.iterations);
    this.getSettings().vaultEncryption = { version: VERSION, kdf: "PBKDF2-SHA256", iterations: this.iterations,
      salt: toBase64(salt), check: await seal(key, CHECK_TEXT, CHECK_CONTEXT) };
    this.key = key;
    this.unlockedBy = "password";
    this.sealedCache.clear();
    this.unreadable.clear();
  }

  // Re-encrypts everything under a new password. The old remembered key is replaced if one was remembered.
  async changePassword(password) {
    if (!this.key) throw new Error(t("settings.encryption.error.unlockFirst"));
    if (!password) throw new Error(t("settings.encryption.error.enterPassword"));
    const remembered = this.isRemembered();
    const salt = randomBytes(16);
    const key = await deriveKey(password, salt, this.iterations);
    this.getSettings().vaultEncryption = { version: VERSION, kdf: "PBKDF2-SHA256", iterations: this.iterations,
      salt: toBase64(salt), check: await seal(key, CHECK_TEXT, CHECK_CONTEXT) };
    this.key = key;
    this.sealedCache.clear();
    if (remembered) await this.remember(true);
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

module.exports = { ITERATIONS, REMEMBERED_KEY_ID, VaultEncryption, keyFileError, keyFileLocation, open, seal, vaultFields };
