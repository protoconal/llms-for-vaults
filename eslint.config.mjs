import js from "@eslint/js";
import globals from "globals";
import noUiLiterals from "./eslint-rules/no-ui-literals.mjs";

export default [
  { ignores: ["main.js", "node_modules/**", ".e2e/**", "test-data/**", "coverage/**"] },
  js.configs.recommended,
  {
    files: ["**/*.js", "**/*.cjs"],
    languageOptions: { sourceType: "commonjs", ecmaVersion: 2022, globals: { ...globals.node, ...globals.browser } },
    rules: {
      // Catch blocks may be empty only when a comment says why the error is safe to ignore.
      "no-empty": ["error", { allowEmptyCatch: false }],
      "no-unused-vars": ["error", { args: "none", caughtErrors: "none", varsIgnorePattern: "^_" }]
    }
  },
  // Localized areas: user-visible text must go through t(). Extend this list as more of src/ is converted.
  {
    files: ["src/settings/**/*.js"],
    plugins: { local: { rules: { "no-ui-literals": noUiLiterals } } },
    rules: { "local/no-ui-literals": "error" }
  },
  { files: ["**/*.mjs"], languageOptions: { sourceType: "module", ecmaVersion: 2022, globals: { ...globals.node } } }
];
