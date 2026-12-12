import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { GitHubRest } from "./facade.ts";

const repositoryPath = (repository: string) => {
  const segments = repository.split("/");
  // "." and ".." survive encoding and would normalize the URL out of repos.
  return segments.length === 2 && segments.every((segment) => !["", ".", ".."].includes(segment))
    ? `repos/${segments.map(encodeURIComponent).join("/")}`
    : undefined;
};

const decodeRepositoryPermissions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ permissions: Schema.Struct({ push: Schema.Boolean }) })),
);

export const makeCanPushRepository = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  return Effect.fn("GitHubDriver.canPushRepository")(
    function* (host: string, repository: string) {
      const path = repositoryPath(repository);
      if (path === undefined) return false;
      const response = yield* api.rest({
        host,
        operation: "canPushRepository",
        path,
        allowReserve: false,
      });
      if (response.status !== 200) return false;
      const decoded = yield* decodeRepositoryPermissions(response.body);
      return decoded.permissions.push;
    },
    Effect.orElseSucceed(() => false),
  );
});
