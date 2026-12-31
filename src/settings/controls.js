const { t } = require("../shared/i18n");

// Adds the Ask / Allow / Deny choices to an Obsidian dropdown and returns it.
function addPolicyOptions(dropdown) {
  return dropdown.addOption("ask", t("settings.controls.policyAsk"))
    .addOption("allow", t("settings.controls.policyAllow"))
    .addOption("deny", t("settings.controls.policyDeny"));
}

// Adds the Ask / Redact / Deny choices to an Obsidian dropdown and returns it.
function addPiiPolicyOptions(dropdown) {
  return dropdown.addOption("ask", t("settings.controls.policyAsk"))
    .addOption("redact", t("settings.controls.policyRedact"))
    .addOption("deny", t("settings.controls.policyDeny"));
}

module.exports = { addPolicyOptions, addPiiPolicyOptions };
