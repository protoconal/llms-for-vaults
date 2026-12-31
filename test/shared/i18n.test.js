const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { requireWithMocks } = require("../../test-support/obsidian-mock");
const { checkLocales } = require("../../scripts/check-locales");

const en = {
  "x.greet": "Hello {name}",
  "x.only": "English only",
  "x.notes_one": "{count} note",
  "x.notes_other": "{count} notes"
};
const de = { "x.greet": "Hallo {name}", "x.notes_one": "{count} Notiz", "x.notes_other": "{count} Notizen", "x.only": "" };

function loadI18n(language) {
  delete require.cache[require.resolve("../../src/shared/i18n")];
  return requireWithMocks("src/shared/i18n.js", {
    obsidian: { getLanguage: () => language },
    "/locales/en.json": en,
    "/locales/de.json": de
  });
}

test("uses Obsidian's language, falling back by region and then to English", () => {
  const i18n = loadI18n("de-AT");
  assert.equal(i18n.getLanguage(), "de");
  assert.equal(i18n.t("x.greet", { name: "Ada" }), "Hallo Ada");
  assert.equal(i18n.t("x.only"), "English only");
  assert.equal(i18n.t("x.missing"), "x.missing");
  assert.equal(i18n.setLanguage("../en"), "en");
  assert.equal(loadI18n("fr").t("x.greet", { name: "Ada" }), "Hello Ada");
});

test("selects plural forms and leaves unknown placeholders and number values untouched", () => {
  const i18n = loadI18n("de");
  assert.equal(i18n.t("x.notes", { count: 1 }), "1 Notiz");
  assert.equal(i18n.t("x.notes", { count: 8080 }), "8080 Notizen");
  i18n.setLanguage("en");
  assert.equal(i18n.t("x.notes", { count: 2 }), "2 notes");
  assert.equal(i18n.t("x.greet"), "Hello {name}");
});

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llms-locales-"));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

test("check-locales reports missing, unused, stale and mismatched keys", t => {
  const root = fixture({
    "src/panel.js": 'const { t } = require("./shared/i18n");\nt("a.used"); t("a.missing"); t("a.count", { count: 2 }); t(dynamicKey);\nt("a.count");',
    "src/other.js": 't("not.checked");',
    "src/Panel.svelte": '<script>\nimport { t } from "./shared/i18n.js";\nconst label = "Script text";\n</script>\n' +
      '<p>{t("a.used", { name: "x" })}<br />&nbsp;</p>\n<!-- A comment -->\n<button title="Hard-coded" onclick={() => go("x")}>Save</button>\n' +
      '<style>p::after { content: "Style"; }</style>',
    "src/locales/en.json": { "a.used": "Used {name}", "a.unused": "Unused", "a.count_one": "One", "a.count_other": "{count}" },
    "src/locales/de.json": { "a.used": "Benutzt {nme}", "a.gone": "Weg", "a.count_few": "{count}" },
    "src/locales/Bad.json": {}
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { errors } = checkLocales({ root });
  assert.deepEqual(errors.sort(), [
    'Bad.json: file name must be a language code such as "de" or "pt-BR".',
    'de.json: "a.gone" is not in en.json.',
    'de.json: "a.used" uses {nme}, which the English text does not have.',
    'en.json: "a.unused" is not used by any t() call.',
    'src/Panel.svelte:7: "Save" must use t().',
    'src/Panel.svelte:7: title="Hard-coded" must use t().',
    'src/panel.js: "a.missing" is missing from en.json; add its English text.',
    "src/panel.js:2: t() keys must be string literals so they can be checked.",
    'src/panel.js:3: "a.count" has only plural forms, so its t() call needs a count.'
  ]);
});

test("check-locales --sync prunes unused English keys and stale translations", t => {
  const root = fixture({
    "src/panel.js": 'const { t } = require("./shared/i18n");\nt("a.used");',
    "src/locales/en.json": { "a.used": "Used", "a.unused": "Unused" },
    "src/locales/de.json": { "a.used": "Benutzt", "a.unused": "Unbenutzt" }
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { errors, changed } = checkLocales({ root, sync: true });
  assert.deepEqual(errors, []);
  assert.equal(changed.length, 2);
  const read = name => JSON.parse(fs.readFileSync(path.join(root, "src/locales", name), "utf8"));
  assert.deepEqual(read("en.json"), { "a.used": "Used" });
  assert.deepEqual(read("de.json"), { "a.used": "Benutzt" });
});
