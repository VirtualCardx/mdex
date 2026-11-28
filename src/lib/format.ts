/**
 * Whole-document markdown formatting via Prettier.
 *
 * Uses the standalone browser build with only the markdown plugin, loaded on
 * demand: Prettier is ~340 KB and never needed before the user asks for a
 * format, so it stays out of the startup bundle. The source editor is the
 * single source of truth the formatted text is applied back to.
 */

/** Format markdown source with Prettier's default markdown style. */
export async function formatMarkdown(source: string): Promise<string> {
  const [{ format }, markdown] = await Promise.all([
    import("prettier/standalone"),
    import("prettier/plugins/markdown"),
  ]);
  return format(source, {
    parser: "markdown",
    plugins: [markdown],
  });
}
