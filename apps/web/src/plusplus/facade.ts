// The one place ++ code reaches this app's internals, so an upstream API reshape is fixed here.
// A top-level read of a binding here is safe only while its source module evaluates before the importer.
export { ClaudeAI, OpenAI } from "../components/Icons";
export type { Icon } from "../components/Icons";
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
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
export { Label } from "../components/ui/label";
export {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
export { Switch } from "../components/ui/switch";
export { Textarea } from "../components/ui/textarea";
export { toastManager } from "../components/ui/toast";
export { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
export { environmentCatalog } from "../connection/catalog";
export { connectionAtomRuntime } from "../connection/runtime";
export { useRelativeTimeState } from "../hooks/useRelativeTimeState";
export { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../hooks/useSettings";
export type { MessageResolver } from "../i18n/messages";
export { focusTerminalOnNavigation } from "../lib/terminalFocus";
export { cn } from "../lib/utils";
export { getCustomModelOptionsByInstance } from "../modelSelection";
export { deriveProviderInstanceEntries } from "../providerInstances";
export type { ProviderInstanceEntry } from "../providerInstances";
export { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
export { appAtomRegistry } from "../rpc/atomRegistry";
export { readProjects, useProject, useProjects, useQuietThreadShell } from "../state/entities";
export {
  EMPTY_SERVER_PROVIDERS,
  providersIgnoringCheckedAtAtom,
  serverEnvironment,
} from "../state/server";
export { useEnvironmentScope } from "../state/session";
export { useAtomCommand } from "../state/use-atom-command";
export { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
export { buildThreadRouteParams } from "../threadRoutes";
