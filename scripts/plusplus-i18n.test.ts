import { assert, describe, it } from "@effect/vitest";

import {
  carryTranslations,
  overlayProblems,
  withoutUpstreamKeys,
  type OverlayCheckInput,
} from "./plusplus-i18n.ts";

describe("withoutUpstreamKeys", () => {
  it("drops keys the upstream catalog holds, so upstream's translation wins", () => {
    assert.deepStrictEqual(withoutUpstreamKeys({ a: "A", b: "B" }, { a: "Upstream A" }), {
      b: "B",
    });
  });
});

describe("carryTranslations", () => {
  it("keeps existing translations, adds new keys in English and drops removed keys", () => {
    const carried = carryTranslations(
      { kept: "Kept", added: "Added" },
      { kept: "Behalten", gone: "Weg" },
    );
    assert.deepStrictEqual(carried, { kept: "Behalten", added: "Added" });
  });

  it("keeps JSX entries by key", () => {
    const jsx = ["PID ", { i: 1 }];
    assert.deepStrictEqual(carryTranslations({ pid: ["PID ", { i: 1 }] }, { pid: jsx }), {
      pid: jsx,
    });
  });
});

const baseInput: OverlayCheckInput = {
  expected: { a: "Alpha" },
  upstream: { u: "Upstream" },
  overlays: { en: { a: "Alpha" }, de: { a: "Alpha de" } },
  defaultLocale: "en",
  untranslatedKeys: [],
};

describe("overlayProblems", () => {
  it("passes a complete, translated overlay", () => {
    assert.deepStrictEqual(overlayProblems(baseInput), []);
  });

  it("fails a key the source produces but the overlay lacks", () => {
    const problems = overlayProblems({ ...baseInput, expected: { a: "Alpha", b: "Beta" } });
    assert.match(problems.join("\n"), /b "Beta" is missing from the overlay en\.json/);
  });

  it("fails a stale overlay key", () => {
    const problems = overlayProblems({
      ...baseInput,
      overlays: { en: { a: "Alpha", old: "Old" }, de: { a: "Alpha de", old: "Alt" } },
    });
    assert.match(problems.join("\n"), /old "Old" in the overlay en\.json is stale/);
  });

  it("fails an overlay key the upstream catalog holds", () => {
    const problems = overlayProblems({ ...baseInput, upstream: { a: "Upstream Alpha" } });
    assert.match(problems.join("\n"), /a is in the upstream catalog/);
  });

  it("fails a key missing from a locale", () => {
    const problems = overlayProblems({ ...baseInput, overlays: { en: { a: "Alpha" }, de: {} } });
    assert.match(problems.join("\n"), /overlay de\.json is missing a "Alpha"/);
  });

  it("fails an untranslated key unless allow-listed", () => {
    const untranslated = { ...baseInput, overlays: { en: { a: "Alpha" }, de: { a: "Alpha" } } };
    assert.match(overlayProblems(untranslated).join("\n"), /overlay de\.json has a untranslated/);
    assert.deepStrictEqual(overlayProblems({ ...untranslated, untranslatedKeys: ["a"] }), []);
  });

  it("fails a locale key the overlay en.json lacks", () => {
    const problems = overlayProblems({
      ...baseInput,
      overlays: { en: { a: "Alpha" }, de: { a: "Alpha de", extra: "Extra" } },
    });
    assert.match(
      problems.join("\n"),
      /overlay de\.json has extra, which the overlay en\.json lacks/,
    );
  });
});
