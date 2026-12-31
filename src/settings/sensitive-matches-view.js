const { groupMatchesByText } = require("../policy/pii-scan");
const { t } = require("../shared/i18n");

const MORE_MATCHES_TEXT = t("settings.sensitiveMatches.moreMatches");

// Lists each matched text with the rules it breaks, using Obsidian's createEl helpers on `el`.
function renderSensitiveMatches(el, rules, { label = t("settings.sensitiveMatches.defaultLabel"), contexts = true, ruleClass = "" } = {}) {
  const list = el.createEl("ul");
  for (const group of groupMatchesByText(rules)) {
    const item = list.createEl("li");
    item.createEl("code", { text: group.text });
    item.createEl("div", { text: t("settings.sensitiveMatches.ruleList", { label, rules: group.rules.join(", ") }), ...(ruleClass && { cls: ruleClass }) });
    if (contexts) for (const context of group.contexts) item.createEl("div", { text: t("settings.sensitiveMatches.context", { context }) });
  }
  if (rules.some(rule => rule.moreMatches)) el.createEl("p", { text: t("settings.sensitiveMatches.moreMatches") });
}

module.exports = { MORE_MATCHES_TEXT, renderSensitiveMatches };
