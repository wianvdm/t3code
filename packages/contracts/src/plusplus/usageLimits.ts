import * as Schema from "effect/Schema";

/** Normalized pay-as-you-go / credit spend in USD; distinct from reset credits. */
export const ServerProviderMonetaryUsage = Schema.Struct({
  usedUsd: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
  remainingUsd: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
  limitUsd: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type ServerProviderMonetaryUsage = typeof ServerProviderMonetaryUsage.Type;

export const ServerProviderMonetaryUsageField = Schema.optional(ServerProviderMonetaryUsage);

/** Multiple authenticated upstream accounts stay separate from the legacy single-account limits. */
export const serverProviderUsageAccountsField = <const Accounts extends Schema.Top>(
  accounts: Accounts,
) => Schema.optional(accounts);

/** Fork sidecar carrier; typed areas live in `@t3tools/plusplus/contracts`. Upstream never reads it. */
export const PlusplusCarrierField = Schema.optionalKey(Schema.Unknown);
