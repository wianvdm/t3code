// The one place ++ code reaches this app's internals, so an upstream API reshape is fixed here.
// Read bindings only inside functions, never at module top level: the facade sits in import cycles through upstream files.
export { APP_VERSION } from "../branding";
export { resolveComposerProviderSelection } from "../components/ChatView.logic";
export { ClaudeAI, OpenAI } from "../components/Icons";
export type { Icon } from "../components/Icons";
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
export { PullRequestGlyph } from "../components/pullRequest/pullRequestIcons";
export {
  useOptionalSettingsScope,
  useSettingsScope,
} from "../components/settings/SettingsScopeContext";
export { projectOverrideWrites } from "../components/settings/scopedSettings";
export type { ScopedSettingsTarget } from "../components/settings/scopedSettings";
export {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
export type { ResolvedSettingsScope } from "../components/settings/settingsScope";
export { useSearchableSetting } from "../components/settings/settingsSearch";
export type { SettingsSearchItem } from "../components/settings/settingsSearch";
export {
  useRunScopedPlan,
  useScopedSettingsWriteAllowed,
} from "../components/settings/useScopedSettings";
export { Button } from "../components/ui/button";
export {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
export { Label } from "../components/ui/label";
export { MiddleTruncate } from "../components/ui/middle-truncate";
export {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
export { Switch } from "../components/ui/switch";
export { Textarea } from "../components/ui/textarea";
export { stackedThreadToast, toastManager } from "../components/ui/toast";
export { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
export { deriveEffectiveComposerModelState } from "../composerDraftStore";
export type { ComposerThreadDraftState } from "../composerDraftStore";
export { environmentCatalog } from "../connection/catalog";
export { connectionAtomRuntime } from "../connection/runtime";
export type { ToolCallDiffTarget } from "../diffPanelStore";
export { useLiveRefresh } from "../hooks/useLiveRefresh";
export { useRelativeTimeState } from "../hooks/useRelativeTimeState";
export { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../hooks/useSettings";
export { m } from "../i18n/messages";
export type { MessageResolver } from "../i18n/messages";
export { draftModelSelectionApplies } from "../lib/chatThreadActions";
export { focusTerminalOnNavigation } from "../lib/terminalFocus";
export { cn, newMessageId, newThreadId } from "../lib/utils";
export { getCustomModelOptionsByInstance } from "../modelSelection";
export {
  NO_PROVIDER_MODEL_SELECTION,
  deriveProviderInstanceEntries,
  providerInstanceEntriesFor,
} from "../providerInstances";
export type { ProviderInstanceEntry } from "../providerInstances";
export { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
export { appAtomRegistry } from "../rpc/atomRegistry";
export { readDesktopUpdateState, useDesktopUpdateState } from "../state/desktopUpdate";
export {
  readProjects,
  useProject,
  useProjects,
  useQuietThreadShell,
  useThreadProjection,
  useThreadVisibleTurnItems,
  useVisibleThreadShells,
} from "../state/entities";
export {
  EMPTY_SERVER_PROVIDERS,
  providersIgnoringCheckedAtAtom,
  serverEnvironment,
} from "../state/server";
export { useEnvironmentScope } from "../state/session";
export { useKnownTerminalSessions } from "../state/terminalSessions";
export { threadEnvironment } from "../state/threads";
export { useAtomCommand } from "../state/use-atom-command";
export { useOrchestrationCommand } from "../state/use-orchestration-command";
export { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
export { buildThreadRouteParams } from "../threadRoutes";
