export const SEAM_REGISTRY_PATH = "plusplus/seams.json";
/** Why a lockfile is refused when the seam registry has no row for a changed package. */
export const LOCKFILE_SCOPE_REASON = "install changed packages outside ++ scope";
export const SYNC_HISTORY_PATH = "plusplus/sync-history.json";
export const SYNC_STATS_PATH = "plusplus/sync-stats.json";
export const REGENERATED_PATHS: ReadonlySet<string> = new Set(["pnpm-lock.yaml"]);
