// The upstream merge UI's share of `facade.ts`, kept apart so the two can change independently.
import { lazy } from "react";

export { ProviderModelPicker } from "../components/chat/ProviderModelPicker";
export { getComposerPromptInjectionState } from "../components/chat/composerProviderState";
export { RenderErrorBoundary } from "../components/RenderErrorBoundary";
export { Badge } from "../components/ui/badge";
export { Checkbox } from "../components/ui/checkbox";
export { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
export { ScrollArea } from "../components/ui/scroll-area";
export { SidebarInset } from "../components/ui/sidebar";
export { Spinner } from "../components/ui/spinner";
export {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
export {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../components/WorkspaceBreadcrumb";
export { WorkspacePageHeader } from "../components/WorkspacePageHeader";
export { isElectron } from "../env";
export { useCopyToClipboard } from "../hooks/useCopyToClipboard";
export { getClientSettings } from "../hooks/useSettings";
export { useTheme } from "../hooks/useTheme";
export { useDiffThemeName } from "../lib/diffRendering";
export { getSyntaxHighlighterPromise } from "../lib/syntaxHighlighting";
export { workspaceAreaProps } from "../lib/workspaceFocus";
export { environmentShell, shellEnvironment } from "../state/shell";
export { hasDesktopNotifications } from "../threadNotifications";

/** Lazy, so the page and its stages stay out of the startup bundle. */
export const LazyUpstreamMergePage = lazy(() =>
  import("./upstreamMerge/UpstreamMergePage").then((module) => ({
    default: module.UpstreamMergePage,
  })),
);
