import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { resolveNewestVersion } from "./update.ts";

it.effect("authenticates each release page until the requested channel is found", () =>
  Effect.gen(function* () {
    const pages: string[] = [];
    const httpClient = HttpClient.make((request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(url.pathname, "/repos/WianVDM/t3code/releases");
      assert.equal(request.headers.accept, "application/vnd.github+json");
      assert.equal(request.headers.authorization, "Bearer gh-token");
      const page = url.searchParams.get("page") ?? "";
      pages.push(page);
      const tag_name = page === "1" ? "v1.2.4-preview.20260101.1" : "v1.2.3-plusplus.4";
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([{ tag_name }])));
    });
    const version = yield* resolveNewestVersion("stable").pipe(
      // CI exports GITHUB_REPOSITORY on every workflow run; discovery must ignore it and
      // keep reading the fork release index, whatever repository the job checked out.
      Effect.provideService(HostProcess.Environment, {
        GH_TOKEN: "gh-token",
        GITHUB_REPOSITORY: "pingdotgg/t3code",
      }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    assert.equal(version, "1.2.3-plusplus.4");
    assert.deepStrictEqual(pages, ["1", "1", "2"]);
  }),
);
