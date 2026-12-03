/* oxlint-disable t3code/no-dom-test-environment -- the pragma is the only way to put one file under jsdom in this package */
// @vitest-environment jsdom
import * as NodeURL from "node:url";
import { assert, describe, it } from "vite-plus/test";

// The setup file runs in every Node-run project, including jsdom ones, where `URL` is jsdom's.
// Importing it here would throw at load time if it built paths from URL objects.
import "./divergentTestsSetup.ts";

describe("divergentTestsSetup under jsdom", () => {
  it("loads while the URL global is jsdom's", () => {
    assert.notStrictEqual<unknown>(globalThis.URL, NodeURL.URL);
  });
});
