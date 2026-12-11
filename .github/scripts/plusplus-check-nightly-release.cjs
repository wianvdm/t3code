async function resolveStableCommit(options, resolveLatestNightlyCommit) {
  const { context, core, explicitVersion } = options;
  if (explicitVersion) {
    core.info(`Explicit stable version ${explicitVersion} builds the dispatched commit.`);
    return { sha: context.sha };
  }

  return resolveLatestNightlyCommit(options);
}

module.exports = { resolveStableCommit };
