// Browser-project twin of divergentTestsSetup.ts: the page cannot read plusplus/seams.json, so it
// imports the list rendered from it by `write-browser-list`. Vite replaces only the literal
// `import.meta.env.X`, so the run switch is read that way, fed by `test.env` in apps/web/vite.config.ts.
/// <reference types="vite-plus/client" />
import { beforeEach } from "vite-plus/test";

import { divergentTests } from "./divergentTests.generated.ts";
import { shouldSkipDivergentTest, titleOfTestTask } from "./divergentTests.ts";

beforeEach((context) => {
  const shouldSkip = shouldSkipDivergentTest({
    list: divergentTests,
    filePath: context.task.file.filepath,
    title: titleOfTestTask(context.task),
    env: { T3_RUN_DIVERGENT_TESTS: import.meta.env.T3_RUN_DIVERGENT_TESTS },
  });
  if (shouldSkip) context.skip();
});
