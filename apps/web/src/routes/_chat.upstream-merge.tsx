import { createFileRoute } from "@tanstack/react-router";
import { Suspense } from "react";

import { LazyUpstreamMergePage } from "../plusplus/facade.upstreamMerge";

function UpstreamMergeRoute() {
  return (
    <Suspense fallback={null}>
      <LazyUpstreamMergePage />
    </Suspense>
  );
}

export const Route = createFileRoute("/_chat/upstream-merge")({
  component: UpstreamMergeRoute,
});
