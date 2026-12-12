import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ForwardCompatibleArray } from "../baseSchemas.ts";
import { ServerProviderMonetaryUsage, serverProviderUsageAccountsField } from "./usageLimits.ts";

const decodeMonetaryUsage = Schema.decodeUnknownSync(ServerProviderMonetaryUsage);
const Accounts = Schema.Struct({
  accounts: serverProviderUsageAccountsField(ForwardCompatibleArray(Schema.String)),
});
const decodeAccounts = Schema.decodeUnknownSync(Accounts);

describe("ServerProviderMonetaryUsage", () => {
  it("accepts partial USD amounts and rejects negative amounts", () => {
    expect(decodeMonetaryUsage({ usedUsd: 0 })).toEqual({ usedUsd: 0 });
    expect(() => decodeMonetaryUsage({ remainingUsd: -1 })).toThrow();
  });
});

describe("serverProviderUsageAccountsField", () => {
  it("retains forward-compatible account decoding", () => {
    expect(decodeAccounts({ accounts: ["current", { fromNewerServer: true }] })).toEqual({
      accounts: ["current"],
    });
  });
});
