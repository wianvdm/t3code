import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { APP_LINK_SCHEME } from "./appLinkSchemes.ts";
import { promptLinkAppPath, promptLinkDeepLink } from "./promptLinks.ts";
import { hostedThreadLink } from "./threadLinks.ts";

describe("link round trips", () => {
  it("opens a copied thread link in the app at that thread", () => {
    const link = hostedThreadLink({
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("mcp:1"),
    });
    const path = promptLinkAppPath(link);
    expect(path).toBe("/env-1/mcp%3A1");
    const deepLink = promptLinkDeepLink(path!);
    expect(deepLink).toBe(`${APP_LINK_SCHEME}://threads/env-1/mcp%3A1`);
    expect(promptLinkAppPath(deepLink)).toBe(path);
  });

  it("maps app scheme and hosted links to in-app paths, and nothing else", () => {
    expect(promptLinkAppPath("t3codeplusplus://new?prompt=hi")).toBe("/new?prompt=hi");
    expect(promptLinkAppPath("t3codeplusplus-dev://threads/env-1/thread-1")).toBe(
      "/env-1/thread-1",
    );
    expect(promptLinkAppPath("t3codeplusplus://app/index.html")).toBeNull();
  });

  it("builds desktop deep links on the T3 Code ++ scheme", () => {
    expect(promptLinkDeepLink("/new?prompt=hi")).toBe("t3codeplusplus://new?prompt=hi");
    expect(promptLinkDeepLink("/env-1/thread-1?prompt=hi")).toBe(
      "t3codeplusplus://threads/env-1/thread-1?prompt=hi",
    );
    expect(promptLinkAppPath(promptLinkDeepLink("/env-1/thread-1"))).toBe("/env-1/thread-1");
  });
});
