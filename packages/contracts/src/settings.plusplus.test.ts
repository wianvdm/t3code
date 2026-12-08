import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ServerSettings, ServerSettingsPatch } from "./settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);

describe("context bridge settings", () => {
  it("decodes older settings without the key to the disabled defaults", () => {
    expect(decodeServerSettings({}).contextBridge).toEqual({
      enabled: false,
      defaultSource: "claudeAgent",
      routes: {},
    });
  });

  it("round-trips a patch and accepts unknown target strings", () => {
    const patch = {
      contextBridge: {
        enabled: true,
        routes: {
          antigravity: { instructions: "default", skills: "pi" },
          pi: { instructions: "someFutureDriver" },
        },
      },
    };
    expect(decodeServerSettingsPatch(patch)).toEqual(patch);
    expect(encodeServerSettings(decodeServerSettings(patch))).toMatchObject(patch);
  });

  it("treats a missing route key as native and stores routes sparsely", () => {
    const settings = decodeServerSettings({
      contextBridge: { enabled: true, routes: { codex: { skills: "default" } } },
    });
    expect(settings.contextBridge.routes["codex"]).toEqual({ skills: "default" });
    expect(settings.contextBridge.routes["codex"]?.instructions).toBeUndefined();
  });
});

describe("plusplus sidecar carrier", () => {
  const carrier = { contextBridge: { enabled: true, defaultSource: "pi", routes: {} }, future: 1 };

  it("stays absent for settings stored before the carrier existed", () => {
    const decoded = decodeServerSettings({});
    expect("plusplus" in decoded).toBe(false);
    expect("plusplus" in encodeServerSettings(decoded)).toBe(false);
  });

  it("round-trips settings and patches verbatim, unknown areas included", () => {
    const decoded = decodeServerSettings({ plusplus: carrier });
    expect(decoded.plusplus).toEqual(carrier);
    expect(encodeServerSettings(decoded).plusplus).toEqual(carrier);
    const patch = decodeServerSettingsPatch({ plusplus: carrier });
    expect(patch.plusplus).toEqual(carrier);
    expect(encodeServerSettingsPatch(patch).plusplus).toEqual(carrier);
  });

  it("keeps the released contextBridge field independent of the carrier", () => {
    const decoded = decodeServerSettings({
      contextBridge: { enabled: true, defaultSource: "claudeAgent", routes: {} },
      plusplus: carrier,
    });
    expect(decoded.contextBridge).toEqual({
      enabled: true,
      defaultSource: "claudeAgent",
      routes: {},
    });
    expect(decoded.plusplus).toEqual(carrier);
  });
});
