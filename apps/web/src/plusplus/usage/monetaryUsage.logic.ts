import { formatUsd } from "@t3tools/shared/usageFormat";
import { readMonetaryUsage, type LimitAccount } from "@t3tools/plusplus-extensions/usageReporting";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/plusplus/facade";

export type MonetaryUsage = NonNullable<LimitAccount["limits"]["monetaryUsage"]>;

export function monetaryUsageOf(limits: LimitAccount["limits"]): MonetaryUsage | null {
  const monetary = readMonetaryUsage(limits);
  if (!monetary) return null;
  const { usedUsd, remainingUsd, limitUsd } = monetary;
  return usedUsd === undefined && remainingUsd === undefined && limitUsd === undefined
    ? null
    : monetary;
}

export function monetaryUsageText(
  monetary: MonetaryUsage,
  resolve: MessageResolver = mSource,
): string {
  return [
    monetary.usedUsd !== undefined
      ? resolve(msg`${{ amount: formatUsd(monetary.usedUsd) }} used`)
      : null,
    monetary.remainingUsd !== undefined
      ? resolve(msg`${{ amount: formatUsd(monetary.remainingUsd) }} left`)
      : null,
    monetary.limitUsd !== undefined
      ? resolve(msg`${{ amount: formatUsd(monetary.limitUsd) }} limit`)
      : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}
