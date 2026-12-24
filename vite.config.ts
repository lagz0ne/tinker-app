import { fileURLToPath } from "node:url";

import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { gates } from "@tinkered/cli/config";
import { tinker } from "@tinkered/cli/vite";
import react from "@vitejs/plugin-react";
import reylo from "reylo/vite";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";

import { clientMeta } from "./scripts/client-meta";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const alias = { "~": at("tinker"), "@": at("src") };

/**
 * Each file in src/routes is a route (TanStack's file-based routes). The plugin writes
 * src/routeTree.gen.ts from them, and puts each route's component in a file of its own that
 * loads with the route. So a new route adds its path and its loader to the start code, no more.
 */
const routes = tanstackRouter({
  target: "react",
  autoCodeSplitting: true,
  routesDirectory: at("src/routes"),
  generatedRouteTree: at("src/routeTree.gen.ts"),
  // Its default header has a comment that turns off every lint rule; `lint` below names the file.
  routeTreeFileHeader: ["// Written by TanStack's router plugin from src/routes. Do not edit."],
  quoteStyle: "double",
  semicolons: true,
});

export default defineConfig({
  // The page's half (`tinker build`, `tinker dev`): its folder and output, the page guard, and in
  // dev the paths that Bun answers. It does nothing in a test run.
  plugins: [
    tinker({ server: ["/rpc", "/api"] }),
    process.env.VITEST ? [] : routes,
    react(),
    clientMeta(at(".")),
  ],
  resolve: { alias },
  test: {
    root: at("."),
    projects: [
      {
        // The server half and the scripts, on the Bun runtime (`bun --bun vp test`).
        plugins: [reylo()],
        resolve: { alias },
        test: {
          name: "server",
          root: at("."),
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/browser/**", "**/node_modules/**", "tests/.gen-*/**"],
        },
      },
      {
        // The page's modules, in a real Chromium.
        plugins: [react()],
        resolve: { alias },
        // Found up front, so a first run does not reload the page mid-test.
        optimizeDeps: {
          include: [
            "@tinkered/core/testing",
            "@tinkered/react",
            "react-dom/client",
            "@tanstack/react-router",
          ],
        },
        test: {
          name: "browser",
          root: at("."),
          include: ["tests/browser/**/*.test.tsx"],
          setupFiles: ["tests/browser/exits.setup.ts"],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium" }],
          },
        },
      },
    ],
  },
  // Markdown fences keep the line breaks we wrote.
  fmt: {
    ignorePatterns: ["src/routeTree.gen.ts"],
    embeddedLanguageFormatting: "off",
    sortImports: {
      customGroups: [{ groupName: "base", elementNamePattern: ["~/**"] }],
      groups: [
        "builtin",
        "external",
        "base",
        "internal",
        ["parent", "sibling", "index"],
        "style",
        "unknown",
      ],
    },
  },
  lint: {
    // Generated, with casts of its own.
    ignorePatterns: ["src/routeTree.gen.ts"],
    plugins: ["eslint", "typescript", "unicorn", "oxc", "import"],
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      { name: "tinker", specifier: "@tinkered/cli/lint" },
    ],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      complexity: ["error", { max: 8 }],
      // A capsule root answers each call with a promise (Core ADR 0128): await it.
      "typescript/no-floating-promises": "error",
      "tinker/blank-lines": "error",
      "tinker/body-steps": "error",
      // Another capsule's cell is read through its export, or changed by its op (ADR 0123).
      "tinker/cell-write": "warn",
      curly: ["error", "multi-line"],
      "import/no-relative-parent-imports": "error",
      // Misreads Vite's `?raw` text imports as missing default exports.
      "import/default": "off",
    },
    // Type errors come from `bun run typecheck` (tsc), so the linter does not type check.
    options: { typeAware: true, typeCheck: false },
    overrides: [
      // Plain Node scripts have no tsconfig, so `@/` cannot reach them.
      {
        files: ["**/*.mjs", "**/*.js", "**/*.cjs"],
        rules: { "import/no-relative-parent-imports": "off" },
      },
      // The kind gate and the cast gate (`tinker check`, types stage): the app's own code.
      { files: ["src/**"], rules: gates },
    ],
  },
});
