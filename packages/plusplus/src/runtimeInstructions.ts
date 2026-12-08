/** Appends the ++ context blocks to upstream's runtime instructions, skipping empty ones. */
export function appendRuntimeContext(
  runtime: {
    readonly bridgedContext?: string | undefined;
    readonly projectInstructions?: string | undefined;
  },
  instructions: string,
): string {
  return [instructions, runtime.bridgedContext, runtime.projectInstructions]
    .filter(Boolean)
    .join("\n\n");
}
