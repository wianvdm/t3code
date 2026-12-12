import type { EnvironmentId } from "@t3tools/contracts";

import {
  ContextBridgeSettingsSection,
  ProviderContextBridgeSection,
} from "./ContextBridgeSettings";

export function ContextBridgeSettingsSlot(props: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
}) {
  return (
    <ContextBridgeSettingsSection
      environmentId={props.environmentId}
      readOnly={props.readOnly || !props.canWriteSettings}
    />
  );
}

export function ProviderContextBridgeSlot(props: {
  readonly environmentId: EnvironmentId | undefined;
  readonly driverOption: unknown;
  readonly driver: string;
  readonly readOnly: boolean;
}) {
  if (props.environmentId === undefined || props.driverOption === undefined) return null;
  return (
    <ProviderContextBridgeSection
      environmentId={props.environmentId}
      driver={props.driver}
      readOnly={props.readOnly}
    />
  );
}
