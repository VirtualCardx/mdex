/**
 * Whole-document markdown formatting via Prettier.
 *
 * Uses the standalone browser build with only the markdown plugin so the
 * bundle stays small; the source editor is the single source of truth the
 * formatted text is applied back to.
 */

import * as prettier from "prettier/standalone";
import * as prettierMarkdown from "prettier/plugins/markdown";

/** Format markdown source with Prettier's default markdown style. */
export async function formatMarkdown(source: string): Promise<string> {
  return prettier.format(source, {
    parser: "markdown",
    plugins: [prettierMarkdown],
  });
}
