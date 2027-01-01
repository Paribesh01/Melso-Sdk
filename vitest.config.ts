import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The example imports the package by its name, like a user would.
  resolve: { alias: { "@paribeshn/melso": fileURLToPath(new URL("./src/index.ts", import.meta.url)) } },
});
