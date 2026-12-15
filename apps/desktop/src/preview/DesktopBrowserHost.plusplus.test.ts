// oxlint-disable effecttsgo/node-builtin-import -- stands in for an Electron debugger.
import { expect, it } from "@effect/vitest";
import { DesktopBrowserEvent } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";

import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(DesktopBrowserEvent));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeCdpMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Number),
      method: Schema.optional(Schema.String),
      sessionId: Schema.optional(Schema.String),
    }),
  ),
);
const key = { threadId: "thread-1", tabId: "tab-1" };

/** A host whose client already draws `key` at full detail, so its screenshots go out at once. */
const makeDrawnHost = Effect.tap(DesktopBrowserHost.make, (host) =>
  Effect.sync(() => host.setCaptureDrawn(key, true)),
);

const makeDebuggee = (
  options: {
    readonly deferFocus?: boolean;
    /** The guest is still loading its first page. */
    readonly loading?: boolean;
    /** Like a guest of a hidden window: it answers a capture only once Electron captures it. */
    readonly drawsOnlyWhenCaptured?: () => boolean;
    /** Electron's capture of this guest never settles. */
    readonly capturesStall?: () => boolean;
    readonly refuse?: (method: string, sessionId: string | undefined) => boolean;
    /** Answers a command at once with this value, unless it returns undefined. */
    readonly answer?: (method: string, sessionId: string | undefined) => unknown;
  } = {},
) => {
  const emitter = new NodeEvents.EventEmitter();
  const pending: Array<() => void> = [];
  const focusChanges: Array<() => void> = [];
  const sent: Array<unknown> = [];
  const methods: Array<string> = [];
  const sessionIds: Array<string | undefined> = [];
  const rejects: Array<() => void> = [];
  const sendWaiters: Array<() => void> = [];
  const focusEmulation: Array<boolean> = [];
  const debuggee = Object.assign(emitter, {
    sendCommand: (
      method: string,
      params?: { id?: number; enabled?: boolean },
      sessionId?: string,
    ) =>
      new Promise((resolve, reject) => {
        if (options.refuse?.(method, sessionId)) {
          reject(new Error("Refused"));
          return;
        }
        if (method === "Target.getTargetInfo") {
          resolve({ targetInfo: { targetId: "GUEST" } });
          return;
        }
        if (method === "Emulation.setFocusEmulationEnabled") {
          focusEmulation.push(params?.enabled === true);
          if (options.deferFocus) focusChanges.push(() => resolve({}));
          else resolve({});
          return;
        }
        const answer = options.answer?.(method, sessionId);
        if (answer !== undefined) {
          resolve(answer);
          return;
        }
        sent.push(params?.id);
        methods.push(method);
        sessionIds.push(sessionId);
        rejects.push(() => reject(new Error("Refused")));
        pending.push(() => resolve({ method }));
        sendWaiters.shift()?.();
      }),
  });
  let destroyed = false;
  let nativeCaptures = 0;
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    capturePage: () => {
      nativeCaptures += 1;
      if (options.capturesStall?.()) return new Promise(() => {});
      if (options.drawsOnlyWhenCaptured?.()) pending.splice(0).forEach((resolve) => resolve());
      return Promise.resolve({});
    },
    getURL: () => "http://localhost/",
    getTitle: () => "Page",
    getUserAgent: () => "Electron",
    isLoadingMainFrame: () => options.loading === true,
    isDestroyed: () => destroyed,
  });
  return {
    tab: {
      webContents: webContents as unknown as Electron.WebContents,
      debugger: debuggee as unknown as Electron.Debugger,
    },
    emit: (method: string, params: unknown) => emitter.emit("message", {}, method, params, ""),
    navigate: () => webContents.emit("did-navigate"),
    domReady: () => webContents.emit("dom-ready"),
    destroy: () => {
      destroyed = true;
    },
    failLoad: (code: number) =>
      webContents.emit("did-fail-load", {}, code, "Failed", "http://localhost/", true),
    /** Ids of the commands the debugger received, in order. */
    sent,
    /** Methods of the same commands, in order. */
    methods,
    /** Sessions of the same commands, in order; undefined for the page. */
    sessionIds,
    /** Refuses the pending command the debugger received with this id. */
    refuse: (id: number) => rejects[sent.indexOf(id)]?.(),
    focusEmulation,
    nativeCaptures: () => nativeCaptures,
    nextSend: () => new Promise<void>((resolve) => sendWaiters.push(resolve)),
    release: () => pending.splice(0).forEach((resolve) => resolve()),
    releaseFirst: () => pending.shift()?.(),
    settleFocus: () => focusChanges.splice(0).forEach((resolve) => resolve()),
  };
};

/**
 * Ids of the replies the host sends, in order. A screenshot's reply leaves after its turn
 * has passed on, so by then the next waiting screenshot, if any, has been sent. Subscribe
 * before sending commands: a new subscriber releases the tab's relay. Screencast frames
 * go to `frames` by the session they were sent to.
 */
const watchReplies = (
  host: DesktopBrowserHost.DesktopBrowserHost["Service"],
  frames: Array<string | undefined> = [],
) =>
  Effect.gen(function* () {
    const replies = yield* Queue.unbounded<number>();
    yield* host.events.pipe(
      Stream.map((line) => decodeEvent(new TextDecoder().decode(line))),
      Stream.runForEach((event) => {
        if (event.type !== "cdp") return Effect.void;
        const { id, method, sessionId } = decodeCdpMessage(event.message);
        if (id !== undefined) return Queue.offer(replies, id);
        if (method === "Page.screencastFrame") frames.push(sessionId);
        return Effect.void;
      }),
      Effect.forkScoped,
    );
    yield* Effect.yieldNow;
    return replies;
  });

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "saves a server tab's download under its CDP guid where the server asked",
  () =>
    Effect.gen(function* () {
      const host = yield* makeDrawnHost;
      const debuggee = makeDebuggee();
      host.attach(key, debuggee.tab);
      const replies = yield* watchReplies(host);
      const paths: Array<string> = [];
      const item = {
        setSavePath: (path: string) => void paths.push(path),
      } as unknown as Electron.DownloadItem;

      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
      const sent = debuggee.nextSend();
      yield* host.handleCommandLine(
        encodeJson({
          type: "cdp",
          ...key,
          message: encodeJson({
            id: 1,
            method: "Browser.setDownloadBehavior",
            params: { behavior: "allowAndName", downloadPath: "/srv/downloads" },
          }),
        }),
      );
      yield* Effect.promise(() => sent);
      debuggee.release();
      expect(yield* Queue.take(replies)).toBe(1);
      debuggee.emit("Page.downloadWillBegin", { guid: "guid-1", suggestedFilename: "r.csv" });
      expect(host.placeDownload(makeDebuggee().tab.webContents, item)).toBe(false);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(true);
      expect(paths).toEqual([NodePath.join("/srv/downloads", "guid-1")]);
      expect(host.placeDownload(debuggee.tab.webContents, item)).toBe(false);
    }),
);
