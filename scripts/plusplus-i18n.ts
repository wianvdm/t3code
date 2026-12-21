#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CLI like i18n-check.ts; synchronous Node APIs keep it small.
// ++ i18n overlay: fork strings live in `<app>/src/plusplus/i18n/translations/[locale].json`, generated
// with `<app>/gt.plusplus.config.json`, so upstream catalogs stay byte-identical. Upstream wins: a key
// that upstream's catalog already holds never enters the overlay. Rules:
// plusplus/docs/development.md. CLI: `node scripts/plusplus-i18n.ts generate | check`.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// JSX entries (`<T>`) are arrays and objects, so values compare by their JSON text.
export type Catalog = Record<string, unknown>;

interface OverlayApp {
  /** Upstream keys the fork's source no longer produces; the upstream catalog keeps them. */
  readonly staleUpstreamKeys: ReadonlyArray<string>;
  /** Overlay keys that read the same as English in some locales (cognates, technical terms). */
  readonly untranslatedKeys: ReadonlyArray<string>;
}

// Add an app by adding its `gt.plusplus.config.json` and an entry here.
const OVERLAY_APPS: Readonly<Record<string, OverlayApp>> = {
  "apps/web": {
    staleUpstreamKeys: [
      "d301890d58e8e79d",
      "2bf4d5fc40e2f0fa",
      "8b21f11b7c0996f8",
      "966bdcf0e0beaf09",
      "e57d9acafee56822",
      "f185179de4cad4e1",
    ],
    untranslatedKeys: [
      "d1c751f4ebde4dc8",
      "817e9ab1f1bccb59",
      "eac49d78fde55950",
      "dac793eb46ef89e4",
      "ed53c6037c9a56f9",
      "730ad93daf52a148",
      "1ab6b5ce462bb551",
      "3c6e7b02cb4c62de",
      "b2ed0922f23dae5a",
      "fb07544e6bc4977f",
      "c93a2c0a3109b0e4",
    ],
  },
  "apps/mobile": {
    staleUpstreamKeys: [],
    untranslatedKeys: ["1ab6b5ce462bb551"],
  },
};

const GT_COMMAND = [process.execPath, "node_modules/gt/bin/main.js", "generate"] as const;
const PLUSPLUS_CONFIG = "gt.plusplus.config.json";
const JSON_INDENT = 2;
const ROOT = NodePath.resolve(import.meta.dirname, "..");

const sameValue = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** Drops keys the upstream catalog holds: upstream's translation wins. */
export function withoutUpstreamKeys(generated: Catalog, upstream: Catalog): Catalog {
  return Object.fromEntries(
    Object.entries(generated).filter(([key]) => !Object.hasOwn(upstream, key)),
  );
}

/** Follows `english` key order, keeps `existing` values by key and gives new keys the English value. */
export function carryTranslations(english: Catalog, existing: Catalog): Catalog {
  return Object.fromEntries(
    Object.entries(english).map(([key, text]) => [
      key,
      Object.hasOwn(existing, key) ? existing[key] : text,
    ]),
  );
}

export interface OverlayCheckInput {
  readonly expected: Catalog;
  readonly upstream: Catalog;
  readonly overlays: Readonly<Record<string, Catalog>>;
  readonly defaultLocale: string;
  readonly untranslatedKeys: ReadonlyArray<string>;
}

export function overlayProblems(input: OverlayCheckInput): ReadonlyArray<string> {
  const source = input.overlays[input.defaultLocale] ?? {};
  const problems: string[] = [];
  for (const [key, text] of Object.entries(input.expected)) {
    if (!Object.hasOwn(source, key)) {
      problems.push(`${key} ${JSON.stringify(text)} is missing from the overlay en.json`);
    } else if (!sameValue(source[key], text)) {
      problems.push(
        `overlay en.json has ${key} ${JSON.stringify(source[key])}, source says ${JSON.stringify(text)}`,
      );
    }
  }
  for (const key of Object.keys(source)) {
    if (!Object.hasOwn(input.expected, key)) {
      problems.push(`${key} ${JSON.stringify(source[key])} in the overlay en.json is stale`);
    }
    if (Object.hasOwn(input.upstream, key)) {
      problems.push(`${key} is in the upstream catalog; delete it from the overlay`);
    }
  }
  for (const [locale, catalog] of Object.entries(input.overlays)) {
    if (locale === input.defaultLocale) continue;
    for (const [key, text] of Object.entries(source)) {
      if (!Object.hasOwn(catalog, key)) {
        problems.push(`overlay ${locale}.json is missing ${key} ${JSON.stringify(text)}`);
      } else if (sameValue(catalog[key], text) && !input.untranslatedKeys.includes(key)) {
        problems.push(`overlay ${locale}.json has ${key} untranslated ${JSON.stringify(text)}`);
      }
    }
    for (const key of Object.keys(catalog)) {
      if (!Object.hasOwn(source, key)) {
        problems.push(`overlay ${locale}.json has ${key}, which the overlay en.json lacks`);
      }
    }
  }
  return problems;
}

interface GenerateCheckResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
  readonly signal?: NodeJS.Signals | null;
}

/**
 * `i18n-check.ts` calls this per app in place of upstream's `gt generate --check`: an overlay
 * app's source also yields overlay keys and no longer yields its stale upstream keys, so its
 * scan is reconciled before it is compared with the upstream catalogs.
 */
export function plusplusGenerateCheck(
  app: string,
  upstreamCheck: () => GenerateCheckResult,
): GenerateCheckResult {
  if (OVERLAY_APPS[app] === undefined) return upstreamCheck();
  const problems = upstreamCatalogProblems(app);
  return { status: problems.length === 0 ? 0 : 1, stdout: "", stderr: problems.join("\n") };
}

function upstreamCatalogProblems(app: string): ReadonlyArray<string> {
  const config = readConfig(app);
  const source: Catalog = readJson(catalogFile(app, config, config.defaultLocale));
  const generated = plusplusReconciled(generateCatalog(app, config), app, source);
  const problems: string[] = [];
  for (const [key, text] of Object.entries(generated)) {
    if (!Object.hasOwn(source, key)) {
      problems.push(`${key} ${JSON.stringify(text)} is missing from en.json`);
    } else if (!sameValue(source[key], text)) {
      problems.push(
        `en.json has ${key} ${JSON.stringify(source[key])}, source says ${JSON.stringify(text)}`,
      );
    }
  }
  for (const key of Object.keys(source)) {
    if (!Object.hasOwn(generated, key)) {
      problems.push(`${key} ${JSON.stringify(source[key])} in en.json is stale`);
    }
  }
  for (const locale of config.locales) {
    problems.push(...localeKeyProblems(locale, source, readJson(catalogFile(app, config, locale))));
  }
  return problems;
}

function localeKeyProblems(locale: string, source: Catalog, catalog: Catalog): Array<string> {
  return [
    ...Object.keys(source)
      .filter((key) => !Object.hasOwn(catalog, key))
      .map((key) => `${locale}.json is missing ${key} ${JSON.stringify(source[key])}`),
    ...Object.keys(catalog)
      .filter((key) => !Object.hasOwn(source, key))
      .map((key) => `${locale}.json has ${key}, which en.json lacks`),
  ];
}

/** Overlay keys are expected extras, stale upstream keys stay expected, and the overlay itself is checked. */
function plusplusReconciled(generated: Catalog, app: string, upstream: Catalog): Catalog {
  const settings = OVERLAY_APPS[app];
  if (settings === undefined) return generated;
  const problems = check(app);
  if (problems.length > 0) {
    throw new Error(`++ i18n overlay is out of step:\n${problems.join("\n")}`);
  }
  const overlay = readOverlay(app, readConfig(app).defaultLocale);
  const expected = Object.fromEntries(
    Object.entries(generated).filter(([key]) => !Object.hasOwn(overlay, key)),
  );
  for (const key of settings.staleUpstreamKeys) {
    if (Object.hasOwn(upstream, key)) expected[key] = upstream[key];
  }
  return expected;
}

const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
const readConfig = (app: string) => readJson(NodePath.join(ROOT, app, "gt.config.json"));
const readPlusplusConfig = (app: string) => readJson(NodePath.join(ROOT, app, PLUSPLUS_CONFIG));

const catalogFile = (app: string, config: { files: { gt: { output: string } } }, locale: string) =>
  NodePath.join(ROOT, app, config.files.gt.output.replace("[locale]", locale));

function readOverlay(app: string, locale: string): Catalog {
  const file = catalogFile(app, readPlusplusConfig(app), locale);
  return NodeFS.existsSync(file) ? readJson(file) : {};
}

const generateFromSource = (app: string) => generateCatalog(app, readPlusplusConfig(app));

function generateCatalog(
  app: string,
  config: { readonly defaultLocale: string; readonly locales: ReadonlyArray<string> },
): Catalog {
  const appDir = NodePath.join(ROOT, app);
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "plusplus-i18n-"));
  try {
    const tmpConfig = NodePath.join(tmp, "gt.config.json");
    NodeFS.writeFileSync(
      tmpConfig,
      JSON.stringify({ ...config, locales: [], files: { gt: { output: `${tmp}/[locale].json` } } }),
    );
    const [command, ...args] = GT_COMMAND;
    const gt = NodeChildProcess.spawnSync(command, [...args, "--config", tmpConfig], {
      cwd: appDir,
      encoding: "utf8",
    });
    if (gt.status !== 0) throw new Error(`${app}: gt generate failed\n${gt.stdout}${gt.stderr}`);
    return readJson(NodePath.join(tmp, `${config.defaultLocale}.json`));
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}

function expectedOverlay(app: string): Catalog {
  const config = readConfig(app);
  const upstream = readJson(catalogFile(app, config, config.defaultLocale));
  return withoutUpstreamKeys(generateFromSource(app), upstream);
}

function generate(app: string): void {
  const config = readPlusplusConfig(app);
  const english = expectedOverlay(app);
  for (const locale of [config.defaultLocale, ...config.locales]) {
    const file = catalogFile(app, config, locale);
    const carried =
      locale === config.defaultLocale
        ? english
        : carryTranslations(english, readOverlay(app, locale));
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, `${JSON.stringify(carried, null, JSON_INDENT)}\n`);
  }
  console.log(`${app}: wrote ${Object.keys(english).length} overlay keys.`);
}

function check(app: string): ReadonlyArray<string> {
  const config = readPlusplusConfig(app);
  const upstreamConfig = readConfig(app);
  const overlays = Object.fromEntries(
    [config.defaultLocale, ...config.locales].map((locale) => [locale, readOverlay(app, locale)]),
  );
  return overlayProblems({
    expected: expectedOverlay(app),
    upstream: readJson(catalogFile(app, upstreamConfig, config.defaultLocale)),
    overlays,
    defaultLocale: config.defaultLocale,
    untranslatedKeys: OVERLAY_APPS[app]?.untranslatedKeys ?? [],
  }).map((problem) => `${app}: ${problem}`);
}

if (import.meta.main) {
  const command = process.argv[2];
  const apps = Object.keys(OVERLAY_APPS);
  if (command === "generate") {
    for (const app of apps) generate(app);
  } else if (command === "check") {
    const problems = apps.flatMap(check);
    if (problems.length > 0) {
      console.error(problems.join("\n"));
      console.error(
        "\nRun `vp run i18n:plusplus:generate`, then translate any new overlay keys in every locale.",
      );
      process.exitCode = 1;
    } else {
      console.log(`++ i18n overlay matches the source in ${apps.join(", ")}.`);
    }
  } else {
    console.error("usage: node scripts/plusplus-i18n.ts <generate | check>");
    process.exitCode = 1;
  }
}
