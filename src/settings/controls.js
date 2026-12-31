const { t } = require("../shared/i18n");

// Adds the Ask / Allow / Deny choices to an Obsidian dropdown and returns it.
function addPolicyOptions(dropdown) {
  return dropdown.addOption("ask", t("settings.controls.policyAsk"))
    .addOption("allow", t("settings.controls.policyAllow"))
    .addOption("deny", t("settings.controls.policyDeny"));
}

module.exports = { addPolicyOptions };
