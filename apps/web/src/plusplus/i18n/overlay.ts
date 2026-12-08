/** Upstream's catalog for `locale` with the ++ overlay on top; `i18n:plusplus:check` keeps their keys disjoint. */
export async function withPlusplusOverlay(upstream: unknown, locale: string): Promise<unknown> {
  const overlay: { default: object } = await import(`./translations/${locale}.json`);
  return Object.assign({}, upstream, overlay.default);
}
