/**
 * Markdown rendering pipeline. Loaded on demand through `loadMarkdownRenderer`
 * (see markdown.ts): markdown-it + highlight.js (every language) + KaTeX +
 * DOMPurify is the bulk of the JS payload, and none of it is needed before
 * the window's first paint.
 *
 * Relative image references (e.g. `assets/foo.png`) are rewritten to the
 * `mdexasset://` custom protocol, which is served from the loaded archive by
 * the Rust backend.
 *
 * The output is sanitized with DOMPurify: documents are untrusted input, and
 * raw HTML that survived into the webview could run script with access to the
 * Tauri IPC.
 */

import DOMPurify from "dompurify";
import MarkdownIt from "markdown-it";
import hljs from "highlight.js";
// The package ships its own types; this shim is a fallback for older versions.
import mdKatex from "@vscode/markdown-it-katex";
import { assetUrl } from "./markdown";

// Code block theme (code panes stay dark in both UI themes) and KaTeX math
// styles. They ship with this chunk, so they are in place before the first
// rendered preview and never block the app's first paint.
import "highlight.js/styles/github-dark.css";
import "katex/dist/katex.min.css";
// The same stylesheets as raw text, inlined into exported HTML files.
import highlightCss from "highlight.js/styles/github-dark.css?raw";
import katexCss from "katex/dist/katex.min.css?raw";

/** Code-theme CSS for standalone HTML exports. */
export const HIGHLIGHT_CSS = highlightCss;
/** KaTeX CSS for standalone HTML exports (fonts are not bundled). */
export const KATEX_CSS = katexCss;

const md: MarkdownIt = new MarkdownIt({
  html: true,
  linkify: true,
  breaks: false,
  highlight(code: string, lang: string): string {
    if (lang && hljs.getLanguage(lang)) {
      try {
        return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
      } catch {
        // fall through to default escaping
      }
    }
    return "";
  },
});

md.use(mdKatex);

/**
 * Minimal GFM task-list support: markdown-it renders `[x]` as literal text
 * by default. This core rule turns a leading `[ ]`/`[x]` in a list item
 * into a disabled checkbox and marks the item for styling.
 */
function taskListsPlugin(md: MarkdownIt): void {
  md.core.ruler.after("inline", "mdex-task-lists", (state) => {
    const tokens = state.tokens;
    for (let i = 2; i < tokens.length; i++) {
      if (tokens[i].type !== "inline") continue;
      if (tokens[i - 1].type !== "paragraph_open") continue;
      const item = tokens[i - 2];
      if (item.type !== "list_item_open") continue;
      const children = tokens[i].children;
      const first = children?.[0];
      if (!first || first.type !== "text") continue;
      const match = /^\[([ xX])\]\s+/.exec(first.content);
      if (!match) continue;
      const checked = match[1].toLowerCase() === "x";
      first.content = first.content.slice(match[0].length);
      const nested = first.children?.[0];
      if (nested && nested.type === "text") {
        nested.content = nested.content.slice(match[0].length);
      }
      const checkbox = new state.Token("html_inline", "", 0);
      checkbox.content = `<input class="task-list-item-checkbox" type="checkbox"${checked ? " checked" : ""} disabled> `;
      children!.unshift(checkbox);
      item.attrJoin("class", "task-list-item");
    }
    return true;
  });
}

md.use(taskListsPlugin);

// Rewrite relative image sources to the mdexasset:// protocol.
const defaultImageRule = md.renderer.rules.image;
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const src = token.attrGet("src") ?? "";
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(src);
  const isAnchor = src.startsWith("#");
  if (src && !hasScheme && !isAnchor && !src.startsWith("/")) {
    // The markdown destination may already be percent-encoded (a path with
    // spaces must be, e.g. `assets/my%20image.png`). Decode each segment
    // back to the raw archive key, then let assetUrl() encode it cleanly.
    const raw = src.replace(/\\/g, "/").replace(/^\.?\//, "");
    const key = raw
      .split("/")
      .map((seg) => {
        try {
          return decodeURIComponent(seg);
        } catch {
          return seg;
        }
      })
      .join("/");
    token.attrSet("src", assetUrl(key));
  }
  return defaultImageRule
    ? defaultImageRule(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options);
};

export function renderMarkdown(source: string): string {
  return DOMPurify.sanitize(md.render(source));
}
