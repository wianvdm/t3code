// ++ code's route into chat-only upstream modules, kept out of facade.ts so the root layout does not load them.
// A top-level read of a binding here is safe only while its source module evaluates before the importer.
export { resolveComposerProviderSelection } from "../components/ChatView.logic";
export { ThreadHoverCard, ThreadHoverCardPopup } from "../components/ThreadHoverCard";
export { AgentElapsed } from "../components/chat/AgentElapsed";
export {
  closeThreadOverlay,
  makeThreadOverlayAtom,
  useThreadOverlay,
} from "../components/chat/ChatOverlayHosts";
export { ProviderModelPicker } from "../components/chat/ProviderModelPicker";
export { ThreadDetailsControl } from "../components/chat/ThreadDetailsControl";
export { ThreadDetailsSection } from "../components/chat/ThreadDetailsSection";
export { V2ItemInspector } from "../components/chat/V2ItemInspector";
export {
  getComposerPromptInjectionState,
  getComposerProviderState,
} from "../components/chat/composerProviderState";
export {
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "../components/chat/threadDetailsPanelStyles";
export { MiddleTruncate } from "../components/ui/middle-truncate";
export { deriveEffectiveComposerModelState } from "../composerDraftStore";
export type { ComposerThreadDraftState } from "../composerDraftStore";
export type { ToolCallDiffTarget } from "../diffPanelStore";
export { draftModelSelectionApplies } from "../lib/chatThreadActions";
export { NO_PROVIDER_MODEL_SELECTION, providerInstanceEntriesFor } from "../providerInstances";
export { useThreadProjection, useThreadVisibleTurnItems } from "../state/entities";
export { useKnownTerminalSessions } from "../state/terminalSessions";
