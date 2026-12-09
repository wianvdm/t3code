import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { resolvePreviousReleaseTag } from "./resolve-previous-release-tag.ts";

it.effect("orders plusplus releases as the upstream base plus an incrementing revision", () =>
  Effect.gen(function* () {
    // Within one upstream base the ++ revision supersedes the base tag, so the
    // previous release of a second revision is the first revision, not the base.
    const second = yield* resolvePreviousReleaseTag("stable", "v0.1.5-plusplus.2", [
      "v0.1.5",
      "v0.1.5-plusplus.1",
      "v0.1.5-plusplus.2",
    ]);
    assert.equal(second, "v0.1.5-plusplus.1");

    // The first ++ release of a base compares against that base's tag.
    const first = yield* resolvePreviousReleaseTag("stable", "v0.1.5-plusplus.1", [
      "v0.1.4-plusplus.3",
      "v0.1.5",
    ]);
    assert.equal(first, "v0.1.5");
  }),
);

it.effect("rolls over to a new upstream base before earlier plusplus revisions", () =>
  Effect.gen(function* () {
    const previous = yield* resolvePreviousReleaseTag("stable", "v0.1.6-plusplus.1", [
      "v0.1.5-plusplus.1",
      "v0.1.5-plusplus.2",
    ]);
    assert.equal(previous, "v0.1.5-plusplus.2");

    const withNightlies = yield* resolvePreviousReleaseTag("stable", "v0.1.6-plusplus.1", [
      "v0.1.6-nightly.20261030.1",
      "v0.1.5-plusplus.2",
    ]);
    assert.equal(withNightlies, "v0.1.5-plusplus.2");
  }),
);
