// The one place ++ server code reaches upstream server internals, so an upstream API reshape is fixed here.
// Read bindings only inside functions, never at module top level: the facade sits in import cycles through upstream files.
export { baseDirFlag } from "../cli/config.ts";
export * as ServerConfig from "../config.ts";
export { expandHomePath, resolveBaseDir } from "../os-jank.ts";
export * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
export * as McpToolAccess from "../mcp/McpToolAccess.ts";
export * as EventStore from "../orchestration-v2/EventStore.ts";
export { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";
export * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
export * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
export { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
export * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
export * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
export * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
export { runMigrations } from "../persistence/Migrations.ts";
export * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
export * as ProjectService from "../project/ProjectService.ts";
export { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
export { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
export * as ServerSettings from "../serverSettings.ts";
export { mapSettingsSecrets } from "../settingsSecrets.ts";
export * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
