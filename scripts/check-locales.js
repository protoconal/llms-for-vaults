#!/usr/bin/env node
// Checks the translation catalogs in src/locales against the t("key") calls in src/.
// `--sync` also removes keys no code uses from en.json and keys en.json lacks from the other catalogs.
// English text is written by hand in en.json; Crowdin writes the other catalogs.
const fs = require("node:fs");
const path = require("node:path");
const { LANGUAGE_CODE } = require("../src/shared/i18n");

const PLURAL_SUFFIX = /_(?:zero|one|two|few|many|other)$/;
const KEY_CALL = /(?<![\w$.])t\(\s*(["'])([^"'\\\n]+)\1/g;
const DYNAMIC_CALL = /(?<![\w$.])t\(\s*(?![\s"')])/g;
const I18N_IMPORT = /shared\/i18n(?:\.js)?["']/;
const PLACEHOLDER = /\{(\w+)\}/g;

function sourceFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (/\.(?:js|mjs|svelte)$/.test(entry.name)) files.push(full);
  }
  return files;
}

// Collects t("key") calls from files that import the i18n module; other files may define their own t.
function usedKeys(srcDir) {
  const keys = new Map();
  const errors = [];
  for (const file of sourceFiles(srcDir)) {
    const source = fs.readFileSync(file, "utf8");
    if (!I18N_IMPORT.test(source)) continue;
    const relative = path.relative(path.dirname(srcDir), file);
    for (const match of source.matchAll(KEY_CALL)) {
      if (!keys.has(match[2])) keys.set(match[2], relative);
    }
    for (const match of source.matchAll(DYNAMIC_CALL)) {
      const line = source.slice(0, match.index).split("\n").length;
      errors.push(`${relative}:${line}: t() keys must be string literals so they can be checked.`);
    }
  }
  return { keys, errors };
}

function readCatalog(file, errors) {
  let catalog;
  try { catalog = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    errors.push(`${path.basename(file)}: invalid JSON (${error.message}).`);
    return null;
  }
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
    errors.push(`${path.basename(file)}: must be a flat JSON object.`);
    return null;
  }
  for (const [key, value] of Object.entries(catalog)) {
    if (typeof value !== "string") errors.push(`${path.basename(file)}: "${key}" must be a string.`);
  }
  return catalog;
}

const placeholders = text => new Set(Array.from(String(text).matchAll(PLACEHOLDER), match => match[1]));
const baseKey = key => key.replace(PLURAL_SUFFIX, "");

function checkLocales({ root = path.resolve(__dirname, ".."), sync = false } = {}) {
  const srcDir = path.join(root, "src");
  const localesDir = path.join(srcDir, "locales");
  const { keys: used, errors } = usedKeys(srcDir);
  const changed = [];
  const enFile = path.join(localesDir, "en.json");
  const en = readCatalog(enFile, errors);
  if (!en) return { errors, changed };

  const isUsed = key => used.has(key) || used.has(baseKey(key));
  for (const [key, file] of used) {
    if (!en[key] && !en[`${key}_other`]) errors.push(`${file}: "${key}" is missing from en.json; add its English text.`);
  }
  const unused = Object.keys(en).filter(key => !isUsed(key));
  for (const [key, value] of Object.entries(en)) {
    if (value === "") errors.push(`en.json: "${key}" has no English text.`);
    if (/_one$/.test(key) && !(`${baseKey(key)}_other` in en)) errors.push(`en.json: "${key}" needs a matching "${baseKey(key)}_other".`);
  }
  if (sync && unused.length) {
    for (const key of unused) delete en[key];
    fs.writeFileSync(enFile, `${JSON.stringify(en, null, 2)}\n`);
    changed.push(`en.json: removed ${unused.length} unused key(s).`);
  } else {
    for (const key of unused) errors.push(`en.json: "${key}" is not used by any t() call.`);
  }

  // A translated plural form (e.g. "_few") is checked against the English "_other" form.
  const english = key => en[key] ?? en[`${baseKey(key)}_other`] ?? en[baseKey(key)];
  for (const name of fs.readdirSync(localesDir).filter(name => name.endsWith(".json") && name !== "en.json").sort()) {
    const language = name.slice(0, -".json".length);
    if (!LANGUAGE_CODE.test(language)) errors.push(`${name}: file name must be a language code such as "de" or "pt-BR".`);
    const file = path.join(localesDir, name);
    const catalog = readCatalog(file, errors);
    if (!catalog) continue;
    const stale = Object.keys(catalog).filter(key => english(key) === undefined);
    if (sync && stale.length) {
      for (const key of stale) delete catalog[key];
      fs.writeFileSync(file, `${JSON.stringify(catalog, null, 2)}\n`);
      changed.push(`${name}: removed ${stale.length} key(s) that en.json no longer has.`);
    } else {
      for (const key of stale) errors.push(`${name}: "${key}" is not in en.json.`);
    }
    for (const [key, value] of Object.entries(catalog)) {
      if (typeof value !== "string" || stale.includes(key)) continue;
      const allowed = placeholders(english(key));
      for (const placeholder of placeholders(value)) {
        if (!allowed.has(placeholder)) errors.push(`${name}: "${key}" uses {${placeholder}}, which the English text does not have.`);
      }
    }
  }
  return { errors, changed };
}

if (require.main === module) {
  const { errors, changed } = checkLocales({ sync: process.argv.includes("--sync") });
  for (const line of changed) console.log(line);
  for (const line of errors) console.error(line);
  if (errors.length) {
    console.error(`\n${errors.length} localization problem(s). See docs/development.md#localization.`);
    process.exit(1);
  }
  console.log("Locale catalogs are consistent with the source.");
}

module.exports = { checkLocales };
