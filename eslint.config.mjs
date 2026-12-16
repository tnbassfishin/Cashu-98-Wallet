import js from "@eslint/js";
import pluginVue from "eslint-plugin-vue";
import tseslint from "typescript-eslint";
import vueParser from "vue-eslint-parser";
import prettierConfig from "eslint-config-prettier";
import globals from "globals";

export default [
  {
    ignores: [
      "dist/**",
      ".quasar/**",
      "node_modules/**",
      "src-capacitor/**",
      "src-cordova/**",
      "src-pwa/node_modules/**",
      "src-pwa/register-sw.js",
      "public/**",
      "playwright-report/**",
      "test-results/**",
      "scripts/**",
    ],
  },
  js.configs.recommended,
  ...pluginVue.configs["flat/essential"],
  {
    files: ["**/*.{js,mjs,cjs,ts,vue}"],
    linterOptions: {
      reportUnusedDisableDirectives: "off",
    },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.browser,
        ...globals.node,
        ga: "readonly",
        cordova: "readonly",
        __statics: "readonly",
        __QUASAR_SSR__: "readonly",
        __QUASAR_SSR_SERVER__: "readonly",
        __QUASAR_SSR_CLIENT__: "readonly",
        __QUASAR_SSR_PWA__: "readonly",
        process: "readonly",
        Capacitor: "readonly",
        chrome: "readonly",
      },
    },
    rules: {
      "prefer-promise-reject-errors": "off",
      "no-debugger": process.env.NODE_ENV === "production" ? "error" : "off",
      "no-var": "error",
      "no-const-assign": "error",
      "prefer-const": [
        "error",
        {
          destructuring: "any",
          ignoreReadBeforeAssign: false,
        },
      ],
      "no-unused-vars": "off",
      "no-undef": "off",
      "no-empty": "off",
      "no-useless-catch": "off",
      "no-constant-condition": "off",
      "no-prototype-builtins": "off",
      "no-case-declarations": "off",
      "no-useless-escape": "off",
      "no-control-regex": "off",
      "no-redeclare": "off",
      "no-async-promise-executor": "off",
      "no-inner-declarations": "off",
      "no-fallthrough": "off",
      "preserve-caught-error": "off",
      "no-useless-assignment": "off",
    },
  },
  {
    files: ["**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
    },
  },
  {
    files: ["**/*.vue"],
    languageOptions: {
      parser: vueParser,
      parserOptions: {
        parser: tseslint.parser,
        ecmaVersion: 2022,
        sourceType: "module",
      },
    },
    rules: {
      "vue/block-lang": ["error", { script: { lang: "ts" } }],
    },
  },
  prettierConfig,
];
