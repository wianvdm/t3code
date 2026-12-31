import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { UPSTREAM_MERGE_WS_METHODS } from "@t3tools/contracts/plusplus/upstreamMerge";

import { appAtomRegistry, connectionAtomRuntime, readProjects } from "../facade";
import { pickUpstreamMergeProject } from "../upstreamRelease.logic";

const checkRelease = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:plusplus:check-upstream-release",
  tag: UPSTREAM_MERGE_WS_METHODS.checkRelease,
});

export async function runManualUpstreamCheck(): Promise<void> {
  const projectRef = pickUpstreamMergeProject(readProjects());
  if (projectRef === null) return;

  await runAtomCommand(
    appAtomRegistry,
    checkRelease,
    {
      environmentId: projectRef.environmentId,
      input: { projectId: projectRef.projectId },
    },
    {
      label: "check upstream release",
      reportFailure: false,
      reportDefect: false,
    },
  );
}
