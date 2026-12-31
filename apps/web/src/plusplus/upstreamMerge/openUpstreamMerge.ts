import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { createElement } from "react";

import { PullRequestGlyph } from "../facade";
import { useMerge } from "./mergeState";

export function useOpenUpstreamMerge(): () => void {
  const navigate = useNavigate();
  return () => void navigate({ to: "/upstream-merge" });
}

export function useUpstreamMergePaletteActions() {
  const gt = useGT();
  const { view } = useMerge();
  const openUpstreamMerge = useOpenUpstreamMerge();
  if (view.button === null) return [];
  return [
    {
      kind: "action" as const,
      value: "action:upstream-merge",
      searchTerms: ["upstream", "merge", "release"],
      title: gt`Open upstream merge`,
      icon: createElement(PullRequestGlyph.merged, { className: "size-4 text-icon-muted" }),
      run: async () => openUpstreamMerge(),
    },
  ];
}
