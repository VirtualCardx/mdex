/**
 * Markdown rendering: the lightweight public API.
 *
 * The pipeline itself (markdown-it, highlight.js with every language, KaTeX,
 * DOMPurify — over 1.3 MB) lives in `markdown-renderer.ts` and is loaded on
 * demand so it never delays the window's first paint. Callers either await
 * `loadMarkdownRenderer()` or render with whatever is available.
 */

// Windows/Android: wry serves custom protocols through an http bridge —
// `<scheme>://localhost/abc` is rewritten to `http://<scheme>.localhost/abc`
// (WebView2 does not fetch non-standard schemes; see wry's
// custom_protocol_workaround). Subresources like <img> must use the bridged
// form directly or the request never reaches the protocol handler.
// macOS/Linux keep the plain scheme URL.
const IS_WINDOWS_OR_ANDROID = /windows|android/i.test(navigator.userAgent);
export const ASSET_PROTOCOL = IS_WINDOWS_OR_ANDROID
  ? "http://mdexasset.localhost/"
  : "mdexasset://localhost/";

/**
 * Build the URL used to load an archive asset inside the webview.
 * Each path segment is encoded but slashes are kept, so the URL stays a
 * plain path — encoding the whole key would turn `/` into `%2F`, which
 * WebView2 URL canonicalization may rewrite.
 */
export function assetUrl(key: string): string {
  return ASSET_PROTOCOL + key.split("/").map(encodeURIComponent).join("/");
}

export type MarkdownRenderer = (source: string) => string;

/** ES modules cache the parser and any previously requested extensions. */
export async function loadMarkdownRenderer(math: boolean, code: boolean) {
  const renderer = await import("./markdown-renderer");
  await renderer.enableFeatures(math, code);
  return renderer;
}
