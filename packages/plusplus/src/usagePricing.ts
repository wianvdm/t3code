// OpenRouter records execution tags like :free or :batch in transcripts;
// rate tables catalog base models without run tags.
export function rateWithOpenRouterFallback<Rate>(
  table: { get(key: string): Rate | undefined },
  key: string,
): Rate | undefined {
  const exact = table.get(key);
  if (exact !== undefined) return exact;
  const slash = key.lastIndexOf("/");
  const colon = key.lastIndexOf(":");
  if (slash === -1 || colon <= slash) return undefined;
  return table.get(key.slice(0, colon));
}
