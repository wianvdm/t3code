import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const TAG_SETTING = "T3CODE_UPSTREAM_MERGE_TAG";
const BASE_SETTING = "T3CODE_UPSTREAM_MERGE_BASE";
const DEFAULT_BASE_BRANCH = "main";

// A leading dash (an option to git) or anything `git check-ref-format` rejects.
const UNSAFE_REF_NAME =
  /^[-/]|[/.]$|^@$|\.\.|@\{|\/\/|(^|\/)\.|\.lock(\/|$)|[\x00-\x20\x7f~^:?*[\\]/;

export class MergeConfig extends Context.Service<
  MergeConfig,
  { readonly tag: string | null; readonly baseBranch: string; readonly error: string | null }
>()("t3/plusplus/upstreamMerge/mergeConfig") {}

const readSetting = Effect.fn("MergeConfig.readSetting")(function* (setting: string) {
  const value = (yield* Config.String(setting).pipe(Config.withDefault(""))).trim();
  return value === "" ? null : value;
});

const refNameError = (setting: string, value: string | null) =>
  value !== null && UNSAFE_REF_NAME.test(value) ? `${setting} is not a valid git ref name` : null;

export const make = Effect.gen(function* () {
  const tag = yield* readSetting(TAG_SETTING);
  const baseBranch = yield* readSetting(BASE_SETTING);
  const error = refNameError(TAG_SETTING, tag) ?? refNameError(BASE_SETTING, baseBranch);
  if (error === null) {
    return MergeConfig.of({ tag, baseBranch: baseBranch ?? DEFAULT_BASE_BRANCH, error });
  }
  yield* Effect.logError(`Upstream merge is disabled: ${error}`);
  return MergeConfig.of({ tag: null, baseBranch: DEFAULT_BASE_BRANCH, error });
}).pipe(Effect.orDie);

export const layer = Layer.effect(MergeConfig, make);
