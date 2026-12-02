// @effect-diagnostics nodeBuiltinImport:off - runs once at test setup, outside any Effect runtime.
// Skips the upstream tests listed in plusplus/seams.json `divergentTests` unless
// T3_RUN_DIVERGENT_TESTS=1. Setup file for Node-run vitest projects; the Playwright project
// uses divergentTestsBrowserSetup.ts because it cannot read the registry from disk.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { beforeEach } from "vite-plus/test";

import {
  shouldSkipDivergentTest,
  titleOfTestTask,
  toRepoRelativePath,
  type DivergentTestEntry,
} from "./divergentTests.ts";

const repoRoot = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
const registryPath = NodeURL.fileURLToPath(
  new URL("../../../../plusplus/seams.json", import.meta.url),
);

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
