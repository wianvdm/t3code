import type { ProviderDriverKind } from "@t3tools/contracts";

import { ModelVendorIcon, usesModelVendorIcon } from "./modelVendorIcon";

export function LimitWindowVendorIconSlot(props: {
  readonly driver: ProviderDriverKind;
  readonly name: string;
}) {
  if (!usesModelVendorIcon(props.driver)) return null;
  return <ModelVendorIcon name={props.name} className="size-3.5 shrink-0" />;
}
