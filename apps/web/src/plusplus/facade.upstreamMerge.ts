// The upstream merge UI's share of `facade.ts`, kept apart so the two can change independently.
import { lazy } from "react";

export { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
export { SidebarInset } from "../components/ui/sidebar";
export { Spinner } from "../components/ui/spinner";
export {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../components/WorkspaceBreadcrumb";
export { WorkspacePageHeader } from "../components/WorkspacePageHeader";
export { isElectron } from "../env";
export { useCopyToClipboard } from "../hooks/useCopyToClipboard";
export { getClientSettings } from "../hooks/useSettings";
export { workspaceAreaProps } from "../lib/workspaceFocus";
export { shellEnvironment } from "../state/shell";
export { hasDesktopNotifications } from "../threadNotifications";

/** Lazy, so the page and its stages stay out of the startup bundle. */
export const LazyUpstreamMergePage = lazy(() =>
  import("./upstreamMerge/UpstreamMergePage").then((module) => ({
    default: module.UpstreamMergePage,
  })),
);
