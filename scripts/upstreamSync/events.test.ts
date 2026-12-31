import { assert, describe, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type {
  UpstreamSyncAction,
  UpstreamSyncEvent,
} from "@t3tools/contracts/plusplus/upstreamSync";
import { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";

import {
  emitEvents,
  recordCheckedFiles,
  runGate,
  say,
  scriptEvents,
  ScriptOutput,
} from "./events.ts";

const JSONL = { events: "jsonl" } as const;
const LONG_SEAM_REASON = `  seam   failed\t${"s".repeat(310)} \n trailing  `;
const LONG_STOP_REASON = `  stop\nreason\t${"雪".repeat(301)}  `;
const LONG_GATE_MESSAGE = `  gate   failure\t${"g".repeat(310)}\nignored second line`;
const ESCAPED_TEXT = 'quote " slash \\ newline \n tab \t carriage \r backspace \b formfeed \f';
const FULL_ACTION: UpstreamSyncAction = {
  kind: "user",
  next: "resume",
  commands: ["git status --short", 'printf "雪\\n"'],
  cwd: "C:\\work tree\\fork",
};

const EVENTS: ReadonlyArray<UpstreamSyncEvent> = [
  {
    _tag: "syncStarted",
    tag: "v9.8.7",
    upstreamRef: "upstream/main",
    pathCount: 2,
  },
  { _tag: "phaseChanged", phase: "resolve", status: "started" },
  {
    _tag: "pathResolved",
    path: "plus+ü/雪/no-flags.ts",
    class: "fork-only",
    rule: ESCAPED_TEXT,
  },
  {
    _tag: "pathResolved",
    path: "renamed.ts",
    class: "seamed",
    rule: "replayed",
    flags: [5, 6],
  },
  {
    _tag: "seamOutcome",
    path: "clean.ts",
    seamId: "demo.clean",
    outcome: "applied",
  },
  {
    _tag: "seamOutcome",
    path: "stopped.ts",
    seamId: "demo.stopped",
    outcome: "conflict",
    stop: 2,
  },
  {
    _tag: "seamOutcome",
    path: "long.ts",
    seamId: "demo.long",
    outcome: "halted",
    reason: LONG_SEAM_REASON,
  },
  {
    _tag: "syncHalted",
    stops: [
      { stop: 1, path: "anchor.ts", reason: "anchor lost" },
      {
        stop: 4,
        paths: ["one.ts", "two 雪.ts"],
        reason: LONG_STOP_REASON,
        action: FULL_ACTION,
      },
      {
        stop: 6,
        reason: "sibling drift",
        action: { kind: "agent", commands: [] },
      },
    ],
  },
  { _tag: "syncReady" },
  { _tag: "syncAlreadyIntegrated", tag: "v9.8.7", baseRef: "origin/main" },
  {
    _tag: "syncFinished",
    branch: "upstream-merge/v9.8.7",
    pushCommands: ["git push origin HEAD", 'gh pr create --title "Sync 雪"'],
  },
];

// Captured from scripts/upstream-sync.ts at 0520f7ee7c; do not regenerate from the split module.
const EXPECTED_JSONL_LINES: ReadonlyArray<string> = [
  '{"_tag":"syncStarted","tag":"v9.8.7","upstreamRef":"upstream/main","pathCount":2}',
  '{"_tag":"phaseChanged","phase":"resolve","status":"started"}',
  '{"_tag":"pathResolved","path":"plus+ü/雪/no-flags.ts","class":"fork-only","rule":"quote \\" slash \\\\ newline \\n tab \\t carriage \\r backspace \\b formfeed \\f"}',
  '{"_tag":"pathResolved","path":"renamed.ts","class":"seamed","rule":"replayed","flags":[5,6]}',
  '{"_tag":"seamOutcome","path":"clean.ts","seamId":"demo.clean","outcome":"applied"}',
  '{"_tag":"seamOutcome","path":"stopped.ts","seamId":"demo.stopped","outcome":"conflict","stop":2}',
  '{"_tag":"seamOutcome","path":"long.ts","seamId":"demo.long","outcome":"halted","reason":"seam failed ssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssss"}',
  '{"_tag":"syncHalted","stops":[{"stop":1,"path":"anchor.ts","reason":"anchor lost"},{"stop":4,"paths":["one.ts","two 雪.ts"],"reason":"stop reason 雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪雪","action":{"kind":"user","next":"resume","commands":["git status --short","printf \\"雪\\\\n\\""],"cwd":"C:\\\\work tree\\\\fork"}},{"stop":6,"reason":"sibling drift","action":{"kind":"agent","commands":[]}}]}',
  '{"_tag":"syncReady"}',
  '{"_tag":"syncAlreadyIntegrated","tag":"v9.8.7","baseRef":"origin/main"}',
  '{"_tag":"syncFinished","branch":"upstream-merge/v9.8.7","pushCommands":["git push origin HEAD","gh pr create --title \\"Sync 雪\\""]}',
  '{"_tag":"gateResult","gate":"passing","status":"passed"}',
  '{"_tag":"gateResult","gate":"failed-bare","status":"failed","detail":"gate failure ggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggggg"}',
  '{"_tag":"gateResult","gate":"failed-detail","status":"failed","detail":"quote \\" slash \\\\ newline \\n tab \\t carriage \\r backspace \\b formfeed \\f"}',
  '{"_tag":"gateResult","gate":"failed-action","status":"failed","detail":"action only","action":{"kind":"agent","commands":[]}}',
  '{"_tag":"gateResult","gate":"failed-detail-action","status":"failed","detail":"both details 雪","action":{"kind":"user","next":"resume","commands":["git status --short","printf \\"雪\\\\n\\""],"cwd":"C:\\\\work tree\\\\fork"}}',
];
const EXPECTED_JSONL = EXPECTED_JSONL_LINES.map((line) => `${line}\n`).join("");

const captureStdout = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const lines: Array<string> = [];
  return effect.pipe(
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: (...args: ReadonlyArray<unknown>) => {
        lines.push(`${args.join(" ")}\n`);
      },
    }),
    Effect.map((value) => ({ value, stdout: lines.join("") })),
  );
};

const emitProtocol = Effect.gen(function* () {
  yield* say(JSONL, "human text that jsonl mode must drop");
  yield* emitEvents(JSONL, EVENTS);
  yield* runGate(JSONL, "passing", Effect.succeed("ok"));
  yield* Effect.result(runGate(JSONL, "failed-bare", Effect.fail({ message: LONG_GATE_MESSAGE })));
  yield* Effect.result(
    runGate(
      JSONL,
      "failed-detail",
      Effect.fail({ message: "message is not used", detail: ESCAPED_TEXT }),
    ),
  );
  yield* Effect.result(
    runGate(
      JSONL,
      "failed-action",
      Effect.fail({ message: "action only", action: { kind: "agent", commands: [] } }),
    ),
  );
  yield* Effect.result(
    runGate(
      JSONL,
      "failed-detail-action",
      Effect.fail({
        message: "message is not used",
        detail: "both details 雪",
        action: FULL_ACTION,
      }),
    ),
  );
});

describe("upstream sync jsonl events", () => {
  it.effect("matches the unchanged script's stdout bytes", () =>
    Effect.gen(function* () {
      const { stdout } = yield* captureStdout(emitProtocol);
      assert.strictEqual(stdout, EXPECTED_JSONL);
    }),
  );
});

const decodeV2 = Schema.decodeUnknownEffect(Schema.fromJsonString(ScriptEvent));

const emitEveryV2Event = Effect.gen(function* () {
  yield* scriptEvents.progress({ label: "Merging", done: 1, total: 2 });
  yield* scriptEvents.item({
    item: {
      path: "a.ts",
      kind: "both-changed",
      area: "area",
      title: "title",
      summary: "summary",
      inputs: { base: "a", ours: null, theirs: "c" },
      changes: [],
      revision: 1,
    },
  });
  yield* scriptEvents.noted({ count: 3 });
  yield* scriptEvents.trial({
    baseSha: "a",
    upstreamSha: "b",
    commits: 1,
    filesChanged: 2,
    filesBoth: 1,
    estimate: 0,
    durationMs: 5,
  });
  yield* scriptEvents.check({
    check: { id: "workflow", label: "Upstream workflows", state: "passed", findings: [] },
  });
  yield* scriptEvents.committed({ sha: "c", parents: ["a", "b"], tree: "d" });
  yield* scriptEvents.failed({ code: "git", lines: ["fatal: no"] });
  yield* scriptEvents.done({});
  yield* recordCheckedFiles(7);
  yield* scriptEvents.done({});
  yield* scriptEvents.done({});
});

describe("upstream merge v2 events", () => {
  it.effect("writes lines the contract decodes, with the recorded file count on done", () =>
    Effect.gen(function* () {
      const lines: Array<string> = [];
      yield* emitEveryV2Event.pipe(
        Effect.provideService(ScriptOutput, (line) => Effect.sync(() => void lines.push(line))),
      );

      const events = yield* Effect.forEach(lines, (line) => decodeV2(line));
      assert.deepStrictEqual(
        events.map((event) => event._tag),
        [
          "progress",
          "item",
          "noted",
          "trial",
          "check",
          "committed",
          "failed",
          "done",
          "done",
          "done",
        ],
      );
      assert.deepStrictEqual(events.slice(-3), [
        { _tag: "done" },
        { _tag: "done", files: 7 },
        { _tag: "done" },
      ]);
    }),
  );
});
