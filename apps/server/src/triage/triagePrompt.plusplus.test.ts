// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  FORK_REPOSITORY,
  FORK_REPOSITORY_URL,
  FORK_SERVE_CLI_COMMAND,
  FORK_TRIAGE_CLI_COMMAND,
  FORK_TRIAGE_ISSUE_URL,
  FORK_TRIAGE_PLAYBOOK_URL,
} from "@t3tools/plusplus/forkIdentity";

import { buildTriageContext, TRIAGE_PLAYBOOK } from "./triagePrompt.ts";

const UPSTREAM_REPOSITORY = "pingdotgg/t3code";

// .github/triage/PLAYBOOK.md is upstream's playbook text, so the fork prompt must equal it
// with only the identity values replaced.
const upstreamPlaybook = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../../../.github/triage/PLAYBOOK.md"),
  "utf8",
);

const identityReplacements: ReadonlyArray<readonly [string, string]> = [
  [
    `https://raw.githubusercontent.com/${UPSTREAM_REPOSITORY}/main/.github/triage/PLAYBOOK.md`,
    FORK_TRIAGE_PLAYBOOK_URL,
  ],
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
  const expected = identityReplacements.reduce(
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
