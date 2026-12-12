/**
 * Typed ++ sidecars for the optional `plusplus` carrier on upstream contract structs.
 * Sidecar-first reads, legacy fallback; dual-writes limited to the `reason` on the
 * `context-bridge.settings-*` seams and the legacy contract entries in `plusplus/seams.json`.
 * All future ++ data is sidecar-only.
 */
import {
  ContextBridgeRoute,
  ContextBridgeSettings,
  type ProjectId,
  type ProjectSettingsOverrides,
  ServerProviderMonetaryUsage,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerSettings,
  TrimmedNonEmptyString,
  UsageLimitSourceAccount,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export type { UsageLimitSourceAccount } from "@t3tools/contracts";

/** Strict stored shape: no decoding defaults, so partial or malformed areas fall back to legacy. */
export const ContextBridgeSidecarSettings = Schema.Struct({
  enabled: Schema.Boolean,
  defaultSource: Schema.String,
  routes: Schema.Record(Schema.String, ContextBridgeRoute),
});
export type ContextBridgeSidecarSettings = typeof ContextBridgeSidecarSettings.Type;

export const ContextBridgeSidecarPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  defaultSource: Schema.optionalKey(Schema.String),
  routes: Schema.optionalKey(Schema.Record(Schema.String, ContextBridgeRoute)),
});
export type ContextBridgeSidecarPatch = typeof ContextBridgeSidecarPatch.Type;

/** Empty monetary usage, empty usage accounts, and empty route maps are authoritative. */
export const MonetaryUsageSidecar = ServerProviderMonetaryUsage;
export const UsageAccountsSidecar = Schema.Array(UsageLimitSourceAccount);
export const StartedAtSidecar = TrimmedNonEmptyString;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeSidecarArea<S extends Schema.Top>(
  schema: S,
  plusplus: unknown,
  key: string,
): Schema.Schema.Type<S> | undefined {
  if (!isPlainRecord(plusplus)) return undefined;
  const value = plusplus[key];
  if (value === undefined) return undefined;
  return Option.getOrUndefined(
    Schema.decodeUnknownOption(schema as never)(value) as Option.Option<Schema.Schema.Type<S>>,
  );
}

function withArea(plusplus: unknown, key: string, value: unknown): Record<string, unknown> {
  return { ...(isPlainRecord(plusplus) ? plusplus : {}), [key]: value };
}

function withoutArea(plusplus: unknown, key: string): Record<string, unknown> | undefined {
  if (!isPlainRecord(plusplus)) return undefined;
  const { [key]: _dropped, ...rest } = plusplus;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export interface ContextBridgeSettingsLike {
  readonly contextBridge?: ContextBridgeSettings | undefined;
  readonly plusplus?: unknown;
}

const DEFAULT_CONTEXT_BRIDGE_SETTINGS: ContextBridgeSettings = Schema.decodeSync(
  ContextBridgeSettings,
)({});

export function readContextBridgeSettings(
  settings: ContextBridgeSettingsLike,
): ContextBridgeSettings {
  return (
    decodeSidecarArea(ContextBridgeSidecarSettings, settings.plusplus, "contextBridge") ??
    settings.contextBridge ??
    DEFAULT_CONTEXT_BRIDGE_SETTINGS
  );
}

export interface PendingBackgroundTaskStartedAtLike {
  readonly startedAt?: string | undefined;
  readonly plusplus?: unknown;
}

export function readPendingBackgroundTaskStartedAt(
  task: PendingBackgroundTaskStartedAtLike,
): string | undefined {
  return decodeSidecarArea(StartedAtSidecar, task.plusplus, "startedAt") ?? task.startedAt;
}

export interface MonetaryUsageLimitsLike {
  readonly monetaryUsage?: ServerProviderMonetaryUsage | undefined;
  readonly plusplus?: unknown;
}

export function readMonetaryUsage(
  limits: MonetaryUsageLimitsLike,
): ServerProviderMonetaryUsage | undefined {
  return (
    decodeSidecarArea(MonetaryUsageSidecar, limits.plusplus, "monetaryUsage") ??
    limits.monetaryUsage
  );
}

export interface UsageAccountsProviderLike {
  readonly usageAccounts?: ReadonlyArray<UsageLimitSourceAccount> | undefined;
  readonly plusplus?: unknown;
}

export function readUsageAccounts(
  provider: UsageAccountsProviderLike,
): ReadonlyArray<UsageLimitSourceAccount> | undefined {
  return (
    decodeSidecarArea(UsageAccountsSidecar, provider.plusplus, "usageAccounts") ??
    provider.usageAccounts
  );
}

/** Dual-write fields for freshly built pending background tasks; both stay absent when unknown. */
export function pendingBackgroundTaskStartedAtFields(startedAt: string | undefined): {
  readonly startedAt?: string;
  readonly plusplus?: { readonly startedAt: string };
} {
  if (startedAt === undefined) return {};
  return { startedAt, plusplus: { startedAt } };
}

/** Only the item's own start is truthful timing; nothing is backfilled when it is unknown. */
export function pendingBackgroundItemStartedAtFields(item: {
  readonly id: unknown;
  readonly startedAt?: DateTime.Utc | null | undefined;
}) {
  return pendingBackgroundTaskStartedAtFields(
    item.startedAt === undefined || item.startedAt === null
      ? undefined
      : DateTime.formatIso(item.startedAt),
  );
}

/** Dual-write fields for freshly built provider snapshots; an empty array is authoritative. */
export function usageAccountsFields(accounts: ReadonlyArray<UsageLimitSourceAccount> | undefined): {
  readonly usageAccounts?: ReadonlyArray<UsageLimitSourceAccount>;
  readonly plusplus?: { readonly usageAccounts: ReadonlyArray<UsageLimitSourceAccount> };
} {
  if (accounts === undefined) return {};
  return { usageAccounts: accounts, plusplus: { usageAccounts: accounts } };
}

export function withMonetaryUsage(
  limits: ServerProviderUsageLimits,
  monetary: ServerProviderMonetaryUsage | undefined,
): ServerProviderUsageLimits {
  const { monetaryUsage: _legacy, plusplus: _carrier, ...rest } = limits;
  const plusplus =
    monetary === undefined
      ? withoutArea(limits.plusplus, "monetaryUsage")
      : withArea(limits.plusplus, "monetaryUsage", monetary);
  return {
    ...rest,
    ...(monetary === undefined ? {} : { monetaryUsage: monetary }),
    ...(plusplus === undefined ? {} : { plusplus }),
  };
}

/** Stamps the sidecar mirror of an account's released monetary usage, preserving other areas. */
export function withUsageAccountSidecars(
  account: UsageLimitSourceAccount,
): UsageLimitSourceAccount {
  return {
    ...account,
    usageLimits: withMonetaryUsage(account.usageLimits, readMonetaryUsage(account.usageLimits)),
  };
}

export function withUsageAccounts(
  provider: ServerProvider,
  accounts: ReadonlyArray<UsageLimitSourceAccount> | undefined,
): ServerProvider {
  const { usageAccounts: _legacy, plusplus: _carrier, ...rest } = provider;
  const plusplus =
    accounts === undefined
      ? withoutArea(provider.plusplus, "usageAccounts")
      : withArea(provider.plusplus, "usageAccounts", accounts);
  return {
    ...rest,
    ...(accounts === undefined ? {} : { usageAccounts: accounts }),
    ...(plusplus === undefined ? {} : { plusplus }),
  } as ServerProvider;
}

export interface ContextBridgeSettingsPatchLike {
  readonly contextBridge?:
    | {
        readonly enabled?: boolean | undefined;
        readonly defaultSource?: string | undefined;
        readonly routes?: Record<string, ContextBridgeRoute> | undefined;
      }
    | undefined;
  readonly plusplus?: unknown;
}

/**
 * Resolves a settings patch against the sidecar-first current settings:
 * enabled/defaultSource merge, routes replace wholesale. A valid sidecar patch
 * area wins over the legacy patch fields. `null` means the patch touches
 * neither representation.
 */
export function mergeContextBridgeSettingsPatch(
  current: ContextBridgeSettingsLike,
  patch: ContextBridgeSettingsPatchLike,
): ContextBridgeSettings | null {
  const area =
    decodeSidecarArea(ContextBridgeSidecarPatch, patch.plusplus, "contextBridge") ??
    patch.contextBridge;
  if (area === undefined) return null;
  const base = readContextBridgeSettings(current);
  return {
    enabled: area.enabled ?? base.enabled,
    defaultSource: area.defaultSource ?? base.defaultSource,
    routes: area.routes ?? base.routes,
  };
}

/** `true` is the only stored value; the whole area is deleted when disabled. */
const TokenEfficiencySidecar = Schema.Literal(true);

interface ProjectOverrideEntryCarrier {
  readonly plusplus?: unknown;
}

function readsTokenEfficiency(entry: unknown): boolean {
  const carrier = (entry as ProjectOverrideEntryCarrier | undefined)?.plusplus;
  return decodeSidecarArea(TokenEfficiencySidecar, carrier, "tokenEfficiency") === true;
}

/** Project-only and default-off: only a stored `true` in that project's own override entry enables it. */
export function readProjectTokenEfficiency(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectId: ProjectId | null,
): boolean {
  if (projectId === null) return false;
  return readsTokenEfficiency(settings.projectSettingsOverrides[projectId]);
}

/** True when any project in this environment is enabled; drives automatic refresh in #77. */
export function anyProjectTokenEfficiencyEnabled(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): boolean {
  for (const entry of Object.values(settings.projectSettingsOverrides)) {
    if (readsTokenEfficiency(entry)) return true;
  }
  return false;
}

/** Project ids enabled in `next` but not in `previous`; drives transition refresh in #77. */
export function newlyEnabledTokenEfficiencyProjects(
  previous: Pick<ServerSettings, "projectSettingsOverrides">,
  next: Pick<ServerSettings, "projectSettingsOverrides">,
): ReadonlyArray<ProjectId> {
  const enabled: ProjectId[] = [];
  for (const [projectId, entry] of Object.entries(next.projectSettingsOverrides)) {
    if (!readsTokenEfficiency(entry)) continue;
    if (readsTokenEfficiency(previous.projectSettingsOverrides[projectId as ProjectId])) continue;
    enabled.push(projectId as ProjectId);
  }
  return enabled;
}

/**
 * The entry with the area set (enabled) or removed (disabled). Upstream keys and other
 * sidecar areas pass through untouched. Returns null when the entry ends up empty,
 * matching upstream's "null removes the entry".
 */
export function withProjectTokenEfficiency(
  entry: ProjectSettingsOverrides,
  enabled: boolean,
): ProjectSettingsOverrides | null {
  const { plusplus: carrier, ...rest } = entry as ProjectSettingsOverrides &
    ProjectOverrideEntryCarrier;
  const plusplus = enabled
    ? withArea(carrier, "tokenEfficiency", true)
    : withoutArea(carrier, "tokenEfficiency");
  const next = { ...rest, ...(plusplus === undefined ? {} : { plusplus }) };
  return Object.keys(next).length === 0 ? null : (next as ProjectSettingsOverrides);
}

export function plusPlusSettingsPatchFields(
  current: ContextBridgeSettingsLike,
  patch: ContextBridgeSettingsPatchLike,
) {
  const contextBridge = mergeContextBridgeSettingsPatch(current, patch);
  const carrier = mergeSidecarCarriers(current.plusplus, patch.plusplus);
  const plusplus = contextBridge === null ? carrier : { ...carrier, contextBridge };
  return {
    ...(contextBridge === null ? {} : { contextBridge }),
    ...(plusplus === undefined ? {} : { plusplus }),
  };
}

/** Shallow carrier merge where the patch record wins; `undefined` keeps output sparse. */
export function mergeSidecarCarriers(
  current: unknown,
  patch: unknown,
): Record<string, unknown> | undefined {
  const merged = {
    ...(isPlainRecord(current) ? current : {}),
    ...(isPlainRecord(patch) ? patch : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}
