import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ModelSelection, ThreadId } from "@t3tools/contracts";
import type { UpstreamSyncRun } from "@t3tools/contracts/plusplus/upstreamSync";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { createModelSelection } from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import { getComposerPromptInjectionState } from "~/components/chat/composerProviderState";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { newMessageId, newThreadId } from "~/lib/utils";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { resolveComposerProviderModelSelection } from "~/plusplus/chat/composerProviderModelSelection";
import { useProject, useQuietThreadShell, useVisibleThreadShells } from "~/state/entities";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import {
  buildHandoffTurnInput,
  handoffFormKey,
  handoffThreadChoices,
  offersAgentHandoff,
} from "./upstreamSync.logic";
import {
  failureMessage,
  upstreamSyncCommands,
  useUpstreamSyncHandoffPrompt,
} from "./upstreamSyncState";

const NEW_THREAD_VALUE = "new-thread";

interface PanelProps {
  readonly environmentId: EnvironmentId;
  readonly run: UpstreamSyncRun;
  readonly onNavigate: () => void;
}

function HandoffThreadLink(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const title = useQuietThreadShell(ref)?.title.trim();
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      className="underline underline-offset-2"
      onClick={props.onNavigate}
    >
      {title || gt("Open thread")}
    </Link>
  );
}

function HandoffForm(props: PanelProps & { readonly initialPrompt: string }) {
  const gt = useGT();
  const { environmentId, run } = props;
  const [threadChoice, setThreadChoice] = useState<ThreadId | null>(null);
  const [pickedModel, setPickedModel] = useState<ModelSelection | null>(null);
  const [prompt, setPrompt] = useState(props.initialPrompt);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentThreadId, setSentThreadId] = useState<ThreadId | null>(null);
  const [offerAgain, setOfferAgain] = useState(false);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const recordHandoff = useAtomCommand(upstreamSyncCommands.recordHandoff, {
    reportFailure: false,
  });
  const canOperate = useAtomValue(upstreamSyncCommands.recordHandoff.permissionAtom(environmentId));
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const project = useProject(scopeProjectRef(environmentId, run.projectId));
  const projectSettings = resolveProjectSettings(settings, run.projectId, project).settings;
  const choices = handoffThreadChoices(useVisibleThreadShells(), {
    environmentId,
    projectId: run.projectId,
  });
  const existingThread = choices.find((thread) => thread.id === threadChoice) ?? null;
  const existingThreadBusy =
    existingThread !== null && threadRuntimeIsActive(existingThread.runtime);

  const threadInstanceId =
    existingThread?.runtime?.providerInstanceId ?? existingThread?.modelSelection.instanceId;
  const lockedProvider =
    providers.find((provider) => provider.instanceId === threadInstanceId)?.driver ?? null;
  const resolved = resolveComposerProviderModelSelection({
    providerStatuses: providers,
    settings,
    activeProjectId: run.projectId,
    draftModelState:
      pickedModel === null
        ? null
        : {
            activeProvider: pickedModel.instanceId,
            modelSelectionByProvider: { [pickedModel.instanceId]: pickedModel },
            modelSelectionExplicit: true,
          },
    threadModelSelection: existingThread?.modelSelection ?? null,
    projectModelSelection: projectSettings.defaultModelSelection,
    promptInjectionState: getComposerPromptInjectionState(prompt),
    threadStarted: existingThread !== null,
    candidateInstanceIds: [threadInstanceId, projectSettings.defaultModelSelection?.instanceId],
    lockedProvider,
    lockedInstanceId: threadInstanceId,
  });
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    resolved.selectedInstanceId,
    resolved.selectedModel,
  );
  const canSend =
    canOperate &&
    !sending &&
    !existingThreadBusy &&
    prompt.trim() !== "" &&
    resolved.selectedProviderEntry !== undefined;

  const selectThread = (value: string | null) => {
    setThreadChoice(value === null || value === NEW_THREAD_VALUE ? null : (value as ThreadId));
    setPickedModel(null);
  };

  const send = async () => {
    setSending(true);
    setError(null);
    const input = buildHandoffTurnInput({
      run,
      existingThread,
      newThreadId: newThreadId(),
      messageId: newMessageId(),
      prompt,
      modelSelection: resolved.selectedModelSelection,
      newThreadRuntimeMode: projectSettings.defaultRuntimeMode,
      createdAt: new Date().toISOString(),
    });
    const started = await startTurn({ environmentId, input });
    if (started._tag !== "Success") {
      setSending(false);
      if (!isAtomCommandInterrupted(started)) {
        setError(failureMessage(started, gt("Could not start the agent.")));
      }
      return;
    }
    setSentThreadId(input.threadId);
    setOfferAgain(false);
    const recorded = await recordHandoff({
      environmentId,
      input: { runId: run.runId, threadId: input.threadId },
    });
    setSending(false);
    if (recorded._tag === "Success" || isAtomCommandInterrupted(recorded)) return;
    setError(
      gt("The agent started, but the sync could not record its thread: {message}", {
        message: failureMessage(recorded, gt("The command failed.")),
      }),
    );
  };

  const threadLabel =
    existingThread === null
      ? gt("New thread")
      : existingThread.title.trim() || gt("Untitled thread");

  const handedThreadId = sentThreadId ?? run.handoffThreadId;
  if (handedThreadId !== undefined && !offerAgain) {
    return (
      <>
        <p className="text-sm">
          <T>Handed to</T>{" "}
          <HandoffThreadLink
            environmentId={environmentId}
            threadId={handedThreadId}
            onNavigate={props.onNavigate}
          />
          {". "}
          <T>Re-run the sync when the agent is done.</T>
        </p>
        {error === null ? null : <p className="text-sm text-destructive">{error}</p>}
        <Button
          variant="outline"
          onClick={() => {
            setError(null);
            setOfferAgain(true);
          }}
        >
          <T>Hand off again</T>
        </Button>
      </>
    );
  }

  return (
    <>
      <div className="space-y-1.5">
        <Label htmlFor="upstream-sync-handoff-thread">
          <T>Thread</T>
        </Label>
        <Select value={threadChoice ?? NEW_THREAD_VALUE} onValueChange={selectThread}>
          <SelectTrigger id="upstream-sync-handoff-thread" size="sm" disabled={sending}>
            <SelectValue>{threadLabel}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={NEW_THREAD_VALUE}>
              <T>New thread</T>
            </SelectItem>
            {choices.map((thread) => {
              const running = threadRuntimeIsActive(thread.runtime);
              const title = thread.title.trim() || gt("Untitled thread");
              return (
                <SelectItem key={thread.id} value={thread.id} disabled={running}>
                  {running ? gt("{title} (running)", { title }) : title}
                </SelectItem>
              );
            })}
          </SelectPopup>
        </Select>
        <p className="text-xs text-muted-foreground">
          {existingThread === null ? (
            <T>The new thread works in the sync worktree.</T>
          ) : (
            <T>The prompt names the sync worktree. The model stays with this thread's provider.</T>
          )}
        </p>
      </div>
      <div className="space-y-1.5">
        <Label>
          <T>Model</T>
        </Label>
        <div>
          <ProviderModelPicker
            environmentId={environmentId}
            disabled={sending}
            activeInstanceId={resolved.selectedInstanceId}
            model={resolved.selectedModel}
            lockedProvider={lockedProvider}
            instanceEntries={resolved.providerInstanceEntries}
            modelOptionsByInstance={modelOptionsByInstance}
            isComposerOwned={false}
            triggerAriaLabel={gt("Model")}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            onInstanceModelChange={(instanceId, model) =>
              setPickedModel(createModelSelection(instanceId, model))
            }
          />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="upstream-sync-handoff-prompt">
          <T>Prompt</T>
        </Label>
        <Textarea
          id="upstream-sync-handoff-prompt"
          className="max-h-64 overflow-y-auto"
          value={prompt}
          disabled={sending}
          onChange={(event) => setPrompt(event.target.value)}
        />
      </div>
      {error === null ? null : <p className="text-sm text-destructive">{error}</p>}
      <Button disabled={!canSend} onClick={() => void send()}>
        <T>Send to agent</T>
      </Button>
    </>
  );
}

function HandoffPrompt(props: PanelProps) {
  const prompt = useUpstreamSyncHandoffPrompt(props.environmentId, props.run.runId);
  if (!AsyncResult.isSuccess(prompt)) {
    return (
      <p className="text-sm text-muted-foreground">
        {AsyncResult.isFailure(prompt) ? (
          <T>Could not load the agent prompt.</T>
        ) : (
          <T>Loading the agent prompt.</T>
        )}
      </p>
    );
  }
  return (
    <HandoffForm
      key={`${handoffFormKey(props.run)}:${prompt.value.prompt}`}
      {...props}
      initialPrompt={prompt.value.prompt}
    />
  );
}

export function UpstreamSyncHandoffPanel(props: PanelProps) {
  const gt = useGT();
  if (!offersAgentHandoff(props.run)) return null;
  return (
    <section aria-label={gt("Agent handoff")} className="space-y-3">
      <h3 className="text-sm font-medium">
        <T>Hand the stops to an agent</T>
      </h3>
      <HandoffPrompt {...props} />
    </section>
  );
}
