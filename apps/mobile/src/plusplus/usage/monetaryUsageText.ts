import type { ServerProviderMonetaryUsage } from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../facade.text";

export function monetaryUsageText(
  monetary: ServerProviderMonetaryUsage | undefined,
  resolve: MessageResolver = mSource,
): string | null {
  if (!monetary) return null;
  const text = [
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
  return text === "" ? null : text;
}
