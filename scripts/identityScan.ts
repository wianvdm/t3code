// oxlint-disable effecttsgo/node-builtin-import -- walks built output with fs and reports through process.exitCode.
// Identity scan: finds places the fork would point users or tooling at upstream.
// `--source` scans tracked source and Markdown against the seam registry's allow-list;
// `--built <dir>...` scans build output for the upstream update feed only, because the web
// bundle legitimately names pingdotgg/t3code (it tracks upstream releases).
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  SEAM_REGISTRY_PATH,
  collectStreamAsString,
  compareText,
  parseSeamRegistry,
  type SeamRegistry,
} from "./seamRegistry.ts";

export interface IdentityPattern {
  readonly name: string;
  readonly regex: RegExp;
}

export interface IdentityHit {
  readonly path: string;
  readonly line: number;
  readonly pattern: string;
  readonly text: string;
}

// Every source pattern must contain UPSTREAM_OWNER: scanTrackedSource prefilters with git grep on it.
const UPSTREAM_OWNER = "pingdotgg";

export const UPSTREAM_IDENTITY_PATTERNS: ReadonlyArray<IdentityPattern> = [
  { name: "upstream-repository", regex: /pingdotgg[/:]t3code/i },
];

// Release pages (`/releases/tag/`) are reading matter; the updater reads the atom feed,
// `latest` and `download` paths, and electron-builder's publish owner.
export const UPSTREAM_UPDATE_FEED_PATTERNS: ReadonlyArray<IdentityPattern> = [
  { name: "upstream-publish-owner", regex: /\bowner["'`]?\s*:\s*["'`]?pingdotgg\b/i },
  // The GitHub API form (repos/<owner>/<repo>/releases/latest) is how the web UI checks upstream.
  {
    name: "upstream-release-feed",
    regex: /(?<!repos\/)pingdotgg\/t3code\/releases(?:\.atom|\/download|\/latest)/i,
  },
];

const SCANNED_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".yml",
  ".yaml",
  ".md",
  ".mdx",
  ".html",
  ".astro",
  ".sh",
]);
// Its path has glob characters the registry path decoder rejects, so it cannot be listed.
const MARKETING_LOCALE_PAGE = "apps/marketing/src/pages/[...locale]/index.astro";
const ISSUE_TEMPLATE_PREFIX = ".github/ISSUE_TEMPLATE/";
const VENDORED_PREFIX = ".repos/";
const MAX_HIT_TEXT = 160;
const BINARY_SNIFF_BYTES = 8192;
const SOURCE_MAP_EXTENSION = ".map";

export function isIdentityScannedPath(path: string): boolean {
  if (path.startsWith(VENDORED_PREFIX)) return false;
  if (path.startsWith(ISSUE_TEMPLATE_PREFIX)) return true;
  return SCANNED_EXTENSIONS.has(NodePath.posix.extname(path).toLowerCase());
}

function snippetAround(line: string, index: number, length: number): string {
  if (line.length <= MAX_HIT_TEXT) return line.trim();
  const start = Math.max(0, index - Math.floor((MAX_HIT_TEXT - length) / 2));
  return line.slice(start, start + MAX_HIT_TEXT).trim();
}

export function scanText(
  path: string,
  content: string,
  patterns: ReadonlyArray<IdentityPattern> = UPSTREAM_IDENTITY_PATTERNS,
): Array<IdentityHit> {
  const hits: Array<IdentityHit> = [];
  const lines = content.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    for (const { name, regex } of patterns) {
      const match = regex.exec(line);
      if (match === null) continue;
      hits.push({
        path,
        line: index + 1,
        pattern: name,
        text: snippetAround(line, match.index, match[0].length),
      });
    }
  }
  return hits;
}

// The allow-list plus any file with an override seam, plus the one unlistable marketing page.
export function identityAllowedPaths(
  registry: Pick<SeamRegistry, "files" | "identityAllowList">,
): Set<string> {
  const overridden = Object.entries(registry.files)
    .filter(
      ([, file]) => "seams" in file && file.seams.some((seam) => seam.mechanism === "override"),
    )
    .map(([path]) => path);
  return new Set([...(registry.identityAllowList ?? []), ...overridden, MARKETING_LOCALE_PAGE]);
}

export function unallowedIdentityHits(
  hits: ReadonlyArray<IdentityHit>,
  allowList: Iterable<string>,
): Array<IdentityHit> {
  const allowed = new Set(allowList);
  return hits.filter((hit) => !allowed.has(hit.path));
}

// Removals are free: only entries the head adds need review.
export function addedAllowListEntries(
  base: ReadonlyArray<string>,
  head: ReadonlyArray<string>,
): Array<string> {
  const known = new Set(base);
  return [...new Set(head)].filter((entry) => !known.has(entry)).sort(compareText);
}

export function renderIdentityHits(hits: ReadonlyArray<IdentityHit>): string {
  return hits.map((hit) => `${hit.path}:${hit.line}: [${hit.pattern}] ${hit.text}`).join("\n");
}

const git = Effect.fn("identityScan.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], {
        cwd,
        stdin: "ignore",
        env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        extendEnv: true,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) => `identity-scan: failed to start git ${args.join(" ")}: ${String(cause)}`,
      ),
    );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) => `identity-scan: failed while reading git ${args.join(" ")}: ${String(cause)}`,
    ),
  );
  // git grep exits 1 when nothing matches.
  if (exitCode !== 0 && !(exitCode === 1 && args[0] === "grep")) {
    return yield* Effect.fail(
      `identity-scan: git ${args.join(" ")} exited with code ${exitCode}: ${stderr.trim()}`,
    );
  }
  return stdout;
}, Effect.scoped);

// Scannable tracked paths of `ref` (the working tree when omitted) that mention the upstream owner.
export const upstreamMentioningPaths = Effect.fn("identityScan.upstreamMentioningPaths")(function* (
  cwd: string,
  ref?: string,
) {
  const grepArgs = ["grep", "-I", "-l", "-z", "-i", "-e", UPSTREAM_OWNER];
  const output = yield* git(cwd, ref === undefined ? grepArgs : [...grepArgs, ref]);
  const refPrefix = ref === undefined ? "" : `${ref}:`;
  return output
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.slice(refPrefix.length))
    .filter(isIdentityScannedPath)
    .sort(compareText);
});

// Scans the tracked files of `ref`, or of the working tree when `ref` is omitted.
export const scanTrackedSource = Effect.fn("identityScan.scanTrackedSource")(function* (
  cwd: string,
  ref?: string,
) {
  const paths = yield* upstreamMentioningPaths(cwd, ref);
  const hits: Array<IdentityHit> = [];
  for (const path of paths) {
    const content =
      ref === undefined
        ? yield* Effect.tryPromise({
            try: () => NodeFSP.readFile(NodePath.join(cwd, path), "utf8"),
            catch: (cause) => `identity-scan: cannot read ${path}: ${String(cause)}`,
          })
        : yield* git(cwd, ["show", `${ref}:${path}`]);
    hits.push(...scanText(path, content));
  }
  return hits;
});

async function builtFilesUnder(directory: string): Promise<Array<string>> {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile() && !entry.name.endsWith(SOURCE_MAP_EXTENSION))
    .map((entry) => NodePath.join(entry.parentPath, entry.name));
}

async function scanBuiltFile(file: string, root: string): Promise<Array<IdentityHit>> {
  const buffer = await NodeFSP.readFile(file);
  if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return [];
  const relativePath = NodePath.relative(root, file).split(NodePath.sep).join("/");
  return scanText(relativePath, buffer.toString("utf8"), UPSTREAM_UPDATE_FEED_PATTERNS);
}

// Hit paths are relative to the scanned directory's parent so they name the directory.
export const scanBuiltOutput = Effect.fn("identityScan.scanBuiltOutput")(function* (
  directories: ReadonlyArray<string>,
) {
  const hits: Array<IdentityHit> = [];
  for (const directory of directories) {
    const root = NodePath.dirname(NodePath.resolve(directory));
    const found = yield* Effect.tryPromise({
      try: async () => {
        const results: Array<IdentityHit> = [];
        for (const file of await builtFilesUnder(directory)) {
          results.push(...(await scanBuiltFile(file, root)));
        }
        return results;
      },
      catch: (cause) => `identity-scan: cannot scan ${directory}: ${String(cause)}`,
    });
    hits.push(...found);
  }
  return hits;
});

const allowedSourcePaths = Effect.fn("identityScan.allowedSourcePaths")(function* (cwd: string) {
  const text = yield* Effect.tryPromise({
    try: () => NodeFSP.readFile(NodePath.join(cwd, SEAM_REGISTRY_PATH), "utf8"),
    catch: (cause) => `identity-scan: cannot read ${SEAM_REGISTRY_PATH}: ${String(cause)}`,
  });
  const registry = yield* parseSeamRegistry(text).pipe(
    Effect.mapError((error) => `identity-scan: ${error.message}`),
  );
  return identityAllowedPaths(registry);
});

const runSource = Effect.fn("identityScan.runSource")(function* (cwd: string) {
  const allowed = yield* allowedSourcePaths(cwd);
  const hits = unallowedIdentityHits(yield* scanTrackedSource(cwd), allowed);
  if (hits.length === 0) return true;
  yield* Console.error(
    `identity-scan: ${hits.length} upstream identity hit(s) outside identityAllowList in ${SEAM_REGISTRY_PATH}:\n${renderIdentityHits(hits)}`,
  );
  return false;
});

const runBuilt = Effect.fn("identityScan.runBuilt")(function* (directories: Array<string>) {
  const hits = yield* scanBuiltOutput(directories);
  if (hits.length === 0) return true;
  yield* Console.error(
    `identity-scan: built output points the updater at upstream:\n${renderIdentityHits(hits)}`,
  );
  return false;
});

const USAGE = "usage: node scripts/identityScan.ts --source | --built <dir>...";

if (import.meta.main) {
  Effect.gen(function* () {
    const [mode, ...rest] = process.argv.slice(2);
    if (mode === "--source" && rest.length === 0) {
      return yield* runSource(NodePath.resolve(import.meta.dirname, ".."));
    }
    if (mode === "--built" && rest.length > 0) return yield* runBuilt(rest);
    return yield* Effect.fail(USAGE);
  }).pipe(
    Effect.catch((message) => Console.error(String(message)).pipe(Effect.as(false))),
    Effect.flatMap((ok) =>
      Effect.sync(() => {
        if (!ok) process.exitCode = 1;
      }),
    ),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
