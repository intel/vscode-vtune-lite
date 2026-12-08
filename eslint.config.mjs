import globals from "globals";
import tseslint from "typescript-eslint";
import stylistic from "@stylistic/eslint-plugin";

export default [
  {
    files: ["src/**/*.ts"],
    plugins: {
      "@stylistic": stylistic
    },
    rules: {
      "@stylistic/member-delimiter-style": [
        "error",
        {
          "multiline": {
            "delimiter": "semi",
            "requireLast": true
          },
          "singleline": {
            "delimiter": "semi",
            "requireLast": false
          }
        }
      ],
      "semi": ["error", "always"],
      "curly": "warn",
      "eqeqeq": ["warn", "always"],
      "no-redeclare": "warn",
      "no-throw-literal": "warn",
      "no-unused-expressions": "warn",
      "indent": ["error", 2, { "SwitchCase": 1 }],
      "linebreak-style": ["error", "unix"],
      "quotes": ["error", "double"],
      "no-empty": "warn",
      "object-curly-spacing": ["error", "always"]
    }
  },
  { languageOptions: { globals: globals.node } },
  ...tseslint.configs.recommended
];
