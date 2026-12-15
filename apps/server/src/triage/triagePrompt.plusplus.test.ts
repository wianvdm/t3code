// oxlint-disable effecttsgo/node-builtin-import -- reads the real triage playbook from the repo.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  FORK_REPOSITORY,
  FORK_REPOSITORY_URL,
  FORK_SERVE_CLI_COMMAND,
  FORK_TRIAGE_CLI_COMMAND,
  FORK_TRIAGE_ISSUE_URL,
} from "@t3tools/plusplus/forkIdentity";

import { buildTriageContext, TRIAGE_PLAYBOOK } from "./triagePrompt.ts";

const UPSTREAM_REPOSITORY = "pingdotgg/t3code";

// .github/triage/PLAYBOOK.md is upstream's playbook text, so the fork prompt must equal it
// with only the identity values replaced.
const upstreamPlaybook = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../../../.github/triage/PLAYBOOK.md"),
  "utf8",
);

// The fork embeds its playbook instead of fetching one, and its CLI is the installed fork build.
const divergences: ReadonlyArray<readonly [string, string]> = [
  [
    `## 3. Check for a newer playbook

Fetch https://raw.githubusercontent.com/${UPSTREAM_REPOSITORY}/main/.github/triage/PLAYBOOK.md.
If it is reachable and its content differs from this text, follow that version
instead of this one. The user may be on an old release with an old copy.
`,
    `## 3. Use this playbook

Follow this playbook as written. The fork ships it with the CLI, so an older copy
means an older fork build.
`,
  ],
  ["runs whatever `t3` npm resolves, while", "runs the installed fork CLI, while"],
  [
    " The one exception is the newer playbook from step 3, which\ncomes from this repo's `main` branch.",
    "",
  ],
];

const identityReplacements: ReadonlyArray<readonly [string, string]> = [
  [
    `https://github.com/${UPSTREAM_REPOSITORY}/issues/new?template=via-triage.yml`,
    FORK_TRIAGE_ISSUE_URL,
  ],
  [`https://github.com/${UPSTREAM_REPOSITORY}`, FORK_REPOSITORY_URL],
  [UPSTREAM_REPOSITORY, FORK_REPOSITORY],
  ["npx t3 triage", FORK_TRIAGE_CLI_COMMAND],
  ["npx t3 serve", FORK_SERVE_CLI_COMMAND],
];

it("playbook is upstream's text with only the fork identity values substituted", () => {
  const expected = [...divergences, ...identityReplacements].reduce(
    (text, [upstream, fork]) => text.split(upstream).join(fork),
    upstreamPlaybook,
  );
  assert.equal(TRIAGE_PLAYBOOK, expected);
  assert.notInclude(TRIAGE_PLAYBOOK, "pingdotgg");
});

it("context file names the fork repository", () => {
  const context = buildTriageContext({
    generatedAt: "2026-09-24T00:00:00.000Z",
    entry: { kind: "cli", cliVersion: "0.0.42", launchedAs: "t3 triage" },
    os: "linux x64",
    nodeVersion: "v26.8.2",
    server: "not running",
    paths: {
      stateDir: "state",
      dbPath: "db",
      settingsPath: "settings",
      logsDir: "logs",
      serviceLogPath: "service",
      desktopBackendLogGlob: "backend",
      relayClientLogPath: "relay",
      serverTracePath: "trace",
      providerEventLogPath: "events",
      terminalLogsDir: "terminals",
      providerStatusCacheDir: "status",
      secretsDir: "secrets",
      sourceCacheDir: "source",
    },
  });
  assert.include(context, `- Repo: ${FORK_REPOSITORY_URL}\n`);
  assert.notInclude(context, "pingdotgg");
});
