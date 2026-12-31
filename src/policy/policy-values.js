const TOOL_POLICY_VALUES = ["ask", "allow", "deny"];
const NOTE_PII_ACTIONS = ["allow", "redact", "block"];
const PII_DEFAULT_POLICY_VALUES = ["ask", "redact", "deny"];

// A missing or unrecognised stored policy is treated as Ask.
function toolPolicyOrAsk(value) {
  return TOOL_POLICY_VALUES.includes(value) ? value : "ask";
}

function piiDefaultPolicyOrAsk(value) {
  return PII_DEFAULT_POLICY_VALUES.includes(value) ? value : "ask";
}

module.exports = { TOOL_POLICY_VALUES, NOTE_PII_ACTIONS, PII_DEFAULT_POLICY_VALUES, toolPolicyOrAsk, piiDefaultPolicyOrAsk };
