// The upstream merge UI's share of `facade.ts`, kept apart so the two can change independently.
import { lazy } from "react";

export { Alert, AlertDescription, AlertTitle } from "../components/ui/alert";
export { Badge } from "../components/ui/badge";
export {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../components/ui/popover";
export { ScrollArea } from "../components/ui/scroll-area";
export { SidebarInset } from "../components/ui/sidebar";
export { Spinner } from "../components/ui/spinner";
export {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../components/WorkspaceBreadcrumb";
export { WorkspacePageHeader } from "../components/WorkspacePageHeader";
export { isElectron } from "../env";
export { useCopyToClipboard } from "../hooks/useCopyToClipboard";
export { getClientSettings, useClientSettings } from "../hooks/useSettings";
export { workspaceAreaProps } from "../lib/workspaceFocus";
export { shellEnvironment } from "../state/shell";
export {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "../threadNotifications";

/** Lazy, so the page and its stages stay out of the startup bundle. */
export const LazyUpstreamMergePage = lazy(() =>
  import("./upstreamMerge/UpstreamMergePage").then((module) => ({
    default: module.UpstreamMergePage,
  })),
);
