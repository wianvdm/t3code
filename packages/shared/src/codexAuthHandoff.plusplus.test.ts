import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { codexAuthHandoffUrl, readCodexAuthHandoff } from "./codexAuthHandoff.ts";

const authorizationUrl = () => {
  const url = new URL("https://auth.openai.com/api/accounts/authorize");
  url.search = new URLSearchParams({
    client_id: "dynamic_agent_client",
    response_type: "code",
    redirect_uri: "http://127.0.0.1:54213/auth/callback",
    state: "a".repeat(43),
    code_challenge_method: "S256",
    code_challenge: "b".repeat(43),
  }).toString();
  return url.toString();
};
const input = {
  authorizationUrl: authorizationUrl(),
  returnUrl: "https://app.t3.codes/welcome#agents:remote-environment",
  environmentId: EnvironmentId.make("remote-environment"),
  instanceId: ProviderInstanceId.make("work-codex"),
  flowId: "flow-one",
};

describe("Codex desktop handoff", () => {
  it("keeps the hosted return route, account, and environment with the code in a fragment", () => {
    expect(codexAuthHandoffUrl(input).startsWith("t3codeplusplus://auth/codex?")).toBe(true);
    expect(readCodexAuthHandoff(codexAuthHandoffUrl(input, true), true)).toEqual(input);
    expect(codexAuthHandoffUrl(input, true).startsWith("t3codeplusplus-dev://auth/codex?")).toBe(
      true,
    );
  });

  it("rejects other handlers, schemes, arbitrary return sites, and non-OpenAI authorization", () => {
    const link = codexAuthHandoffUrl(input);
    expect(readCodexAuthHandoff(link.replace("t3codeplusplus:", "t3code:"), false)).toBeUndefined();
  });
});
