import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class InvalidReleaseVersionError extends Schema.TaggedError<InvalidReleaseVersionError>()(
  "InvalidReleaseVersionError",
  { version: Schema.String },
) {
  override get message(): string {
    return `Invalid release version '${this.version}'; expected X.Y.Z with an optional channel suffix such as -plusplus.N.`;
  }
}

// The suffix must start with `-`: npm and Electron reject `0.1.5.1`-style versions.
const RELEASE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

export const assertReleaseVersion = Effect.fn("assertReleaseVersion")(function* (version: string) {
  if (!RELEASE_VERSION.test(version)) {
    return yield* new InvalidReleaseVersionError({ version });
  }
  return version;
});
