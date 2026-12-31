// Flags user-visible text passed to Obsidian UI APIs as a literal instead of through t() from src/shared/i18n.js.
// Strings without letters ("%", "", "→") are allowed, as are values that are not literals.
const TEXT_METHODS = new Set(["setName", "setDesc", "setButtonText", "setPlaceholder", "setTooltip", "setText", "setTitle"]);
const CREATE_METHODS = new Set(["createEl", "createDiv", "createSpan"]);
const TEXT_PROPERTIES = new Set(["text", "title", "placeholder", "aria-label"]);
const ACCESSIBLE_ATTRIBUTES = new Set(["aria-label", "title", "placeholder"]);
const LETTER = /\p{L}/u;

function literalText(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral") return node.quasis.map(q => q.value.cooked).join("");
  return null;
}

function calleeName(node) {
  const callee = node.callee;
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") return callee.property.name;
  return null;
}

function propertyName(property) {
  if (property.computed) return null;
  if (property.key.type === "Identifier") return property.key.name;
  if (property.key.type === "Literal") return String(property.key.value);
  return null;
}

// True when `object` is an argument of createEl/createDiv/createSpan, directly or as its nested `attr`.
function isCreateOptions(object) {
  let node = object;
  if (node.parent?.type === "Property" && propertyName(node.parent) === "attr") node = node.parent.parent;
  const call = node.parent;
  return call?.type === "CallExpression" && call.arguments.includes(node) && CREATE_METHODS.has(calleeName(call));
}

export default {
  meta: {
    type: "suggestion",
    docs: { description: "Require t() for user-visible text in Obsidian UI calls" },
    schema: [],
    messages: { literal: "Use t() from src/shared/i18n.js for user-visible text instead of {{text}}." }
  },
  create(context) {
    const report = node => {
      const text = literalText(node);
      if (text !== null && LETTER.test(text)) {
        context.report({ node, messageId: "literal", data: { text: JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}…` : text) } });
      }
    };
    return {
      NewExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "Notice") report(node.arguments[0]);
      },
      CallExpression(node) {
        const name = calleeName(node);
        if (TEXT_METHODS.has(name)) report(node.arguments[0]);
        else if (name === "addOption") report(node.arguments[1]);
        else if (name === "setAttribute" && ACCESSIBLE_ATTRIBUTES.has(literalText(node.arguments[0]))) report(node.arguments[1]);
      },
      Property(node) {
        if (TEXT_PROPERTIES.has(propertyName(node)) && isCreateOptions(node.parent)) report(node.value);
      }
    };
  }
};
