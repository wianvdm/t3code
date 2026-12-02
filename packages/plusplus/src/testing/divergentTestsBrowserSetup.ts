// Browser-project twin of divergentTestsSetup.ts: the page cannot read plusplus/seams.json, so
// it imports the list rendered from it by `node scripts/divergent-tests-gate.ts write-browser-list`.
// The run switch arrives through `test.env` in apps/web/vite.config.ts, because a page sees no process.env.
import { beforeEach } from "vite-plus/test";

import { divergentTests } from "./divergentTests.generated.ts";
import { shouldSkipDivergentTest, titleOfTestTask } from "./divergentTests.ts";

// The plusplus package does not load Vite's client types, which declare import.meta.env.
const { env } = import.meta as ImportMeta & {
  readonly env: Readonly<Record<string, string | undefined>>;
};

beforeEach((context) => {
  const shouldSkip = shouldSkipDivergentTest({
    list: divergentTests,
    filePath: context.task.file.filepath,
    title: titleOfTestTask(context.task),
    env,
  });
  if (shouldSkip) context.skip();
});
