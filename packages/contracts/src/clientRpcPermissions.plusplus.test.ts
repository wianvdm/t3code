import { describe, expect, it } from "vite-plus/test";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "./auth.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { TOKEN_EFFICIENCY_WS_METHODS } from "./plusplus/tokenEfficiency.ts";
import {
  UPSTREAM_MERGE_GUARDED_RPC_SCOPES,
  UPSTREAM_MERGE_SERVER_RPC_SCOPES,
  UPSTREAM_MERGE_WS_METHODS,
} from "./plusplus/upstreamMerge.ts";
import {
  UPSTREAM_SYNC_GUARDED_RPC_SCOPES,
  UPSTREAM_SYNC_SERVER_RPC_SCOPES,
  UPSTREAM_SYNC_WS_METHODS,
} from "./plusplus/upstreamSync.ts";

describe("token-efficiency client RPC permissions", () => {
  it("allows readers to inspect status and exact content", () => {
    expect(clientRpcRequiredScopes(TOKEN_EFFICIENCY_WS_METHODS.view, {})).toEqual([]);
  });

  it("requires settings-write authority for a manual refresh", () => {
    expect(clientRpcRequiredScopes(TOKEN_EFFICIENCY_WS_METHODS.refresh, {})).toEqual([
      AuthSettingsWriteScope,
    ]);
  });
});

describe("upstream-sync client RPC permissions", () => {
  it("requires operate authority for every method that changes a run", () => {
    for (const method of Object.keys(UPSTREAM_SYNC_GUARDED_RPC_SCOPES)) {
      expect(clientRpcRequiredScopes(method, {})).toEqual([AuthOrchestrationOperateScope]);
    }
    expect(Object.keys(UPSTREAM_SYNC_GUARDED_RPC_SCOPES).toSorted()).toEqual(
      [
        UPSTREAM_SYNC_WS_METHODS.start,
        UPSTREAM_SYNC_WS_METHODS.cancel,
        UPSTREAM_SYNC_WS_METHODS.resume,
        UPSTREAM_SYNC_WS_METHODS.rerun,
        UPSTREAM_SYNC_WS_METHODS.finish,
        UPSTREAM_SYNC_WS_METHODS.discard,
        UPSTREAM_SYNC_WS_METHODS.recordHandoff,
      ].toSorted(),
    );
  });

  it("lets readers see a run without operate authority", () => {
    for (const method of Object.keys(UPSTREAM_SYNC_SERVER_RPC_SCOPES)) {
      expect(clientRpcRequiredScopes(method, {})).toEqual([]);
      expect(
        UPSTREAM_SYNC_SERVER_RPC_SCOPES[method as keyof typeof UPSTREAM_SYNC_SERVER_RPC_SCOPES],
      ).toBe(AuthOrchestrationReadScope);
    }
  });
});

describe("upstream-merge client RPC permissions", () => {
  const reads: ReadonlyArray<string> = [
    UPSTREAM_MERGE_WS_METHODS.subscribe,
    UPSTREAM_MERGE_WS_METHODS.itemContent,
    UPSTREAM_MERGE_WS_METHODS.stopOutput,
  ];

  it("requires operate authority for every method but the three reads", () => {
    for (const method of Object.keys(UPSTREAM_MERGE_GUARDED_RPC_SCOPES)) {
      expect(clientRpcRequiredScopes(method, {})).toEqual([AuthOrchestrationOperateScope]);
    }
    expect(Object.keys(UPSTREAM_MERGE_GUARDED_RPC_SCOPES).toSorted()).toEqual(
      Object.values(UPSTREAM_MERGE_WS_METHODS)
        .filter((method) => !reads.includes(method))
        .toSorted(),
    );
  });

  it("lets readers watch a run and open its items and output", () => {
    expect(UPSTREAM_MERGE_SERVER_RPC_SCOPES).toEqual(
      Object.fromEntries(reads.map((method) => [method, AuthOrchestrationReadScope])),
    );
    for (const method of reads) expect(clientRpcRequiredScopes(method, {})).toEqual([]);
  });
});
