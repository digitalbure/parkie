import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["lib/**", "node_modules/**", "coverage/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "no-console": ["warn", { allow: ["warn", "error"] }],
    },
  },
  {
    // The domain core is pure TypeScript: no Firebase / Google Cloud imports (CLAUDE.md).
    files: ["src/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["firebase", "firebase/*", "firebase-admin", "firebase-admin/*"],
              message: "The domain core must not import Firebase.",
            },
            {
              group: ["firebase-functions", "firebase-functions/*", "@google-cloud/*"],
              message: "The domain core must not import Cloud Functions or Google Cloud SDKs.",
            },
            {
              group: ["../index", "../health", "../../index"],
              message: "The domain core must not depend on function entry points.",
            },
          ],
        },
      ],
    },
  },
);
