// oxlint-disable effecttsgo/node-builtin-import -- runs once at test setup, outside any Effect runtime.
// Skips the upstream tests listed in plusplus/seams.json `divergentTests` unless
// T3_RUN_DIVERGENT_TESTS=1. Setup file for Node-run vitest projects; the Playwright project
// uses divergentTestsBrowserSetup.ts because it cannot read the registry from disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { beforeEach } from "vite-plus/test";

import {
  shouldSkipDivergentTest,
  titleOfTestTask,
  toRepoRelativePath,
  type DivergentTestEntry,
} from "./divergentTests.ts";

// Plain strings, not URL objects: jsdom replaces the URL global, and fileURLToPath rejects its instances.
const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
const registryPath = NodePath.join(repoRoot, "plusplus", "seams.json");

function readDivergentTests(): ReadonlyArray<DivergentTestEntry> {
  const registry: { readonly divergentTests?: ReadonlyArray<DivergentTestEntry> } = JSON.parse(
    NodeFS.readFileSync(registryPath, "utf8"),
  );
  return registry.divergentTests ?? [];
}

const divergentTests = readDivergentTests();

beforeEach((context) => {
  const shouldSkip = shouldSkipDivergentTest({
    list: divergentTests,
    filePath: toRepoRelativePath(context.task.file.filepath, repoRoot),
    title: titleOfTestTask(context.task),
    env: process.env,
  });
  if (shouldSkip) context.skip();
});
