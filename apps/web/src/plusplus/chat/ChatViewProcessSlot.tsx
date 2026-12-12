import type { ComponentProps } from "react";

import { ProcessDetailsDialogHost } from "./ProcessDetailsDialogHost";

export function ChatViewProcessSlot(props: ComponentProps<typeof ProcessDetailsDialogHost>) {
  return <ProcessDetailsDialogHost {...props} />;
}
