// Credentials (provider API keys and the ChromaDB token) can come from three sources, tried in a ranked order:
// - "vault": a key saved in plugin data (data.json). Unencrypted, but it travels with the vault (sync, git, copies).
// - "obsidian": a named secret in Obsidian's Keychain (secret storage). Encrypted, local to this vault on this
//   device and readable by other plugins in the vault. The plugin stores only the secret's name.
// - "environment": an environment variable bound to its endpoint (see env-keys.js). Never saved.
// Resolved values live only in memory (provider keys as chatKey/embeddingKey, and chromaToken) and are re-read
// before use, so edits made in Obsidian's Keychain settings apply without a restart.
const { environmentCredential } = require("./env-keys");

const CURRENT_PREFIX = "llms-for-vaults-";
const PROVIDER_PREFIX = `${CURRENT_PREFIX}provider-`;
const SETTING_PREFIX = `${CURRENT_PREFIX}setting-`;
// Where vault-crypto.js remembers the vault encryption key on this device; never offered as a credential.
const REMEMBERED_KEY_ID = `${CURRENT_PREFIX}vault-encryption-key`;
const CREDENTIAL_SOURCES = Object.freeze(["vault", "obsidian", "environment"]);
const MODEL_KINDS = ["chat", "embedding"];
// Host labels too generic to identify a provider when matching Keychain entry names.
const GENERIC_LABELS = new Set(["api", "www", "com", "net", "org", "app", "dev", "cloud", "local", "localhost", "openai-compatible"]);

// Obsidian 1.11.4 and later keep secrets outside the vault, in the operating system's keychain where available.
function secretStorage(app) {
  const store = app?.secretStorage;
  return store && typeof store.getSecret === "function" && typeof store.setSecret === "function" ? store : null;
}

function secureStorageAvailable(app) {
  return secretStorage(app) !== null;
}

// Secret IDs are lowercase alphanumerics and dashes. Provider IDs are UUIDs, so the mapping is stable and unique.
function slug(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

// Keychain entries earlier versions created for each provider and for the ChromaDB token.
function providerSecretId(provider) {
  return `${PROVIDER_PREFIX}${slug(provider.id)}`;
}

function settingSecretId(name) {
  return `${SETTING_PREFIX}${slug(name)}`;
}

function readSecret(app, name) {
  const store = secretStorage(app);
  if (!store || !name) return "";
  try { return store.getSecret(name) || ""; }
  catch { return ""; }
}

// A complete ranking: known sources in the given order, then any missing ones in the default order.
function normalizeOrder(order) {
  const known = Array.isArray(order) ? order.filter((source, index) => CREDENTIAL_SOURCES.includes(source) && order.indexOf(source) === index) : [];
  return [...known, ...CREDENTIAL_SOURCES.filter(source => !known.includes(source))];
}

// A per-target override replaces the global order; null means "use the global order".
function effectiveOrder(settings, override) {
  return normalizeOrder(Array.isArray(override) ? override : settings.credentialOrder);
}

// What each source holds for one target, in ranked order. `detail` names the Keychain entry or variable.
function credentialCandidates(app, { order, secretName, vaultValue, environment }) {
  const values = {
    vault: { value: vaultValue || "", detail: "" },
    obsidian: { value: readSecret(app, secretName), detail: secretName || "" },
    environment: { value: environment?.value || "", detail: environment?.name || "" }
  };
  return order.map(source => ({ source, ...values[source] }));
}

function firstCredential(candidates) {
  return candidates.find(candidate => candidate.value) || { source: "", value: "", detail: "" };
}

// Without a `kind` (model discovery and the provider dialog, which serve both kinds), the environment source is
// the chat variable for the provider's URL or, failing that, the embedding one.
function providerEnvironment(provider, kind) {
  if (kind) return environmentCredential(kind, provider.url);
  const chat = environmentCredential("chat", provider.url);
  return chat.value ? chat : environmentCredential("embedding", provider.url);
}

function providerCandidates(app, settings, provider, kind) {
  return credentialCandidates(app, { order: effectiveOrder(settings, provider.credentialOrder), secretName: provider.secretName,
    vaultValue: provider.vaultKey, environment: providerEnvironment(provider, kind) });
}

function providerCredential(app, settings, provider, kind) {
  return firstCredential(providerCandidates(app, settings, provider, kind));
}

function chromaCandidates(app, settings) {
  return credentialCandidates(app, { order: effectiveOrder(settings, settings.chromaCredentialOrder),
    secretName: settings.chromaSecretName, vaultValue: settings.chromaVaultToken,
    environment: environmentCredential("chroma", settings.chromaUrl) });
}

function chromaCredential(app, settings) {
  return firstCredential(chromaCandidates(app, settings));
}

// Re-reads the credentials the selected providers and ChromaDB use. It never throws: an invalid selection is
// reported by applyModelSelection where the user changes it.
function refreshCredentials(settings, app) {
  for (const kind of MODEL_KINDS) {
    const provider = (settings.modelProviders || []).find(item => item.id === settings[`${kind}Selection`]?.providerId);
    if (provider) settings[`${kind}Key`] = providerCredential(app, settings, provider, kind).value;
  }
  settings.chromaToken = chromaCredential(app, settings).value;
}

function providerTokens(provider) {
  const tokens = new Set();
  try {
    for (const label of new URL(provider.url).hostname.split(/[.-]/)) tokens.add(label.toLowerCase());
  } catch { /* An invalid URL contributes no tokens. */ }
  for (const word of String(provider.name || "").toLowerCase().split(/[^a-z0-9]+/)) tokens.add(word);
  return [...tokens].filter(token => token.length >= 3 && !/^\d+$/.test(token) && !GENERIC_LABELS.has(token));
}

// Keychain entries whose names mention the provider's host or name, for the user to choose from. They are only
// suggestions: a name match does not prove the secret belongs to this endpoint, so none is used automatically.
function matchingSecrets(app, provider) {
  const store = secretStorage(app);
  if (!store || typeof store.listSecrets !== "function") return [];
  let ids;
  try { ids = store.listSecrets(); }
  catch { return []; }
  const tokens = providerTokens(provider);
  return (Array.isArray(ids) ? ids : [])
    .filter(id => typeof id === "string" && id !== provider.secretName && id !== REMEMBERED_KEY_ID && !id.startsWith(PROVIDER_PREFIX) &&
      tokens.some(token => id.toLowerCase().includes(token)) && readSecret(app, id))
    .sort();
}

// Moves plaintext keys written by earlier versions (provider `key`, top-level chromaToken) to the Keychain entry
// those versions used, or to the vault key when there is no secret storage, and records which Keychain entry each
// target uses. Returns true when data.json must be rewritten.
function migrateCredentials(settings, app) {
  const store = secretStorage(app);
  let changed = Boolean(settings.chatKey || settings.embeddingKey);
  const adopt = (holder, nameField, vaultField, legacy, id) => {
    if (typeof holder[vaultField] !== "string") holder[vaultField] = "";
    if (typeof holder[nameField] !== "string") {
      holder[nameField] = readSecret(app, id) ? id : "";
      changed = true;
    }
    if (!legacy) return;
    changed = true;
    if (store) {
      // A value already in the Keychain wins over the plaintext copy, which is dropped either way.
      if (!readSecret(app, id)) store.setSecret(id, legacy);
      if (!holder[nameField]) holder[nameField] = id;
    } else if (!holder[vaultField]) {
      holder[vaultField] = legacy;
    }
  };
  for (const provider of settings.modelProviders || []) {
    const legacy = typeof provider.key === "string" ? provider.key : "";
    delete provider.key;
    adopt(provider, "secretName", "vaultKey", legacy, providerSecretId(provider));
    if (provider.credentialOrder !== undefined && !Array.isArray(provider.credentialOrder)) provider.credentialOrder = null;
  }
  const legacyChroma = typeof settings.chromaToken === "string" ? settings.chromaToken : "";
  settings.chromaToken = "";
  adopt(settings, "chromaSecretName", "chromaVaultToken", legacyChroma, settingSecretId("chromaToken"));
  settings.credentialOrder = normalizeOrder(settings.credentialOrder);
  if (!Array.isArray(settings.chromaCredentialOrder)) settings.chromaCredentialOrder = null;
  return changed;
}

// The object written to data.json: resolved credentials are left out. Vault keys are saved, by the user's choice:
// as plaintext, or with encryption on (see vault-crypto.js) only as ciphertext. A plaintext key that has no
// ciphertext yet (encryption on but still locked) is kept rather than lost; the next save after unlocking seals it.
function persistableSettings(settings) {
  const { chatKey: _chatKey, embeddingKey: _embeddingKey, chromaToken: _chromaToken, ...saved } = settings;
  const encrypted = Boolean(settings.vaultEncryption);
  const vaultValue = (holder, field, sealedField) => {
    const result = { ...holder };
    if (!encrypted) delete result[sealedField];
    else if (result[sealedField] || !result[field]) delete result[field];
    if (encrypted && !result[sealedField]) delete result[sealedField];
    return result;
  };
  saved.modelProviders = (settings.modelProviders || [])
    .map(({ key: _key, ...rest }) => vaultValue(rest, "vaultKey", "vaultKeySealed"));
  return vaultValue(saved, "chromaVaultToken", "chromaVaultTokenSealed");
}

// Blanks the Keychain entry this plugin created for a removed provider (secret storage cannot delete entries).
// Entries the user chose, or that another target still uses, are left alone.
function clearProviderSecret(app, provider, settings) {
  const store = secretStorage(app);
  const id = providerSecretId(provider);
  if (!store || provider.secretName !== id) return;
  const inUse = (settings?.modelProviders || []).some(item => item.id !== provider.id && item.secretName === id) ||
    settings?.chromaSecretName === id;
  if (!inUse && readSecret(app, id)) store.setSecret(id, "");
}

module.exports = { CREDENTIAL_SOURCES, chromaCandidates, chromaCredential, clearProviderSecret, effectiveOrder,
  matchingSecrets, migrateCredentials, normalizeOrder, persistableSettings, providerCandidates, providerCredential,
  REMEMBERED_KEY_ID, providerSecretId, refreshCredentials, secureStorageAvailable, settingSecretId };
