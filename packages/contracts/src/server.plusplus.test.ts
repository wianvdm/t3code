import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ServerProvider } from "./server.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);

const baseProviderSnapshot = {
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
};

describe("ServerProvider", () => {
  it("round-trips the plusplus carrier and leaves released snapshots without one", () => {
    const encode = Schema.encodeSync(ServerProvider);
    const decodedBase = decodeServerProvider(baseProviderSnapshot);
    expect("plusplus" in decodedBase).toBe(false);

    const carrier = { usageAccounts: [], future: 1 };
    const decoded = decodeServerProvider({ ...baseProviderSnapshot, plusplus: carrier });
    expect(decoded.plusplus).toEqual(carrier);
    const wire = JSON.parse(JSON.stringify(encode(decoded)));
    expect(wire.plusplus).toEqual(carrier);
    expect(decodeServerProvider(wire)).toEqual(decoded);
  });
});
