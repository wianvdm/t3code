import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Tracer from "effect/Tracer";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerMetadata = Layer.merge(
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (workspaceRoot) =>
      Effect.succeed({
        canonicalKey: `github.com/t3tools/${workspaceRoot.split("/").at(-1)}`,
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: `git@github.com:t3tools/${workspaceRoot.split("/").at(-1)}.git`,
        },
        rootPath: workspaceRoot,
      }),
  }),
  Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: (workspaceRoot) => Effect.succeed(`${workspaceRoot}/favicon.svg`),
  }),
);

class EnrichmentCompletions extends Context.Service<EnrichmentCompletions, Queue.Queue<void>>()(
  "t3/project/ProjectService.plusplus.test/EnrichmentCompletions",
) {}

const layerEnrichmentCompletions = Layer.effectContext(
  Effect.gen(function* () {
    const completions = yield* Queue.unbounded<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (
            span.name === "ProjectEnrichmentService.resolveRepositoryIdentity" ||
            span.name === "ProjectEnrichmentService.resolveFavicon"
          ) {
            Queue.offerUnsafe(completions, undefined);
          }
        };
        return span;
      },
    });
    return Context.make(EnrichmentCompletions, completions).pipe(
      Context.add(Tracer.Tracer, tracer),
    );
  }),
);

const layerProjectServiceBaseFor = (
  projectMetadataLayer: Layer.Layer<
    | ProjectFaviconResolver.ProjectFaviconResolver
    | RepositoryIdentityResolver.RepositoryIdentityResolver
  >,
) =>
  RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(layerWorkspacePaths),
    Layer.provideMerge(projectMetadataLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
  );

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "project-service-test-" }).pipe(
  Layer.provide(NodeServices.layer),
);

// The artifact-cleanup test must observe the same ServerConfig the service was
// built with, so only this variant exposes FileSystem/Path/ServerConfig.
const layerTestExposingRuntimeFor = (
  projectMetadataLayer: Layer.Layer<
    | ProjectFaviconResolver.ProjectFaviconResolver
    | RepositoryIdentityResolver.RepositoryIdentityResolver
  >,
) =>
  layerProjectServiceBaseFor(projectMetadataLayer).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerConfig)),
    Layer.provideMerge(layerEnrichmentCompletions),
  );

it.layer(Layer.empty)("ProjectService", (it) => {
  it.effect("deletion removes the project's artifacts without touching a sibling's", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const artifactsRoot = path.join(stateDir, "artifacts", "projects");

      const targetId = ProjectId.make("project:artifacts-target");
      const siblingId = ProjectId.make("project:artifacts-sibling");
      // Artifact directories URI-encode the raw id so Windows accepts ':' in path segments.
      const targetArtifacts = path.join(artifactsRoot, encodeURIComponent(targetId));
      const siblingArtifacts = path.join(artifactsRoot, encodeURIComponent(siblingId));
      yield* service.create({
        commandId: CommandId.make("command:artifacts-target:create"),
        projectId: targetId,
        title: "Artifacts target",
        workspaceRoot: "/work/artifacts-target",
      });
      yield* service.create({
        commandId: CommandId.make("command:artifacts-sibling:create"),
        projectId: siblingId,
        title: "Artifacts sibling",
        workspaceRoot: "/work/artifacts-sibling",
      });

      const targetFile = path.join(targetArtifacts, "nested", "output.txt");
      const siblingFile = path.join(siblingArtifacts, "keep.txt");
      yield* fileSystem.makeDirectory(path.join(targetArtifacts, "nested"), { recursive: true });
      yield* fileSystem.writeFileString(targetFile, "target artifact");
      yield* fileSystem.makeDirectory(siblingArtifacts, { recursive: true });
      yield* fileSystem.writeFileString(siblingFile, "sibling artifact");

      yield* service.delete({
        commandId: CommandId.make("command:artifacts-target:delete"),
        projectId: targetId,
      });

      assert.isFalse(yield* fileSystem.exists(targetArtifacts));
      assert.equal(yield* fileSystem.readFileString(siblingFile), "sibling artifact");

      const sharedFile = path.join(artifactsRoot, "shared.txt");
      yield* fileSystem.writeFileString(sharedFile, "shared artifact");
      for (const id of [".", ".."] as const) {
        const projectId = ProjectId.make(id);
        yield* service.create({
          commandId: CommandId.make(`command:artifacts-traversal:${id}:create`),
          projectId,
          title: `Artifacts traversal ${id}`,
          workspaceRoot: `/work/artifacts-traversal-${id.length}`,
        });
        yield* service.delete({
          commandId: CommandId.make(`command:artifacts-traversal:${id}:delete`),
          projectId,
        });
        assert.equal(yield* fileSystem.readFileString(sharedFile), "shared artifact");
        assert.equal(yield* fileSystem.readFileString(siblingFile), "sibling artifact");
        assert.isTrue(yield* fileSystem.exists(artifactsRoot));
      }
    }).pipe(Effect.provide(layerTestExposingRuntimeFor(layerMetadata))),
  );
});
