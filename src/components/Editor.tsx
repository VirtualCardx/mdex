/**
 * CodeMirror 6 markdown editor.
 *
 * The view is created once per document (App remounts this component with a
 * fresh `key` when a document is opened). Callbacks are kept in refs so the
 * extension array can be built a single time.
 */

import { useEffect, useRef } from "react";
import { EditorView, keymap, placeholder, highlightActiveLine, highlightActiveLineGutter } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { runFormatAction } from "../lib/actions";
import type { CursorInfo } from "../lib/types";

export interface EditorProps {
  initialDoc: string;
  onChange: (doc: string) => void;
  onCursor: (pos: CursorInfo) => void;
  onScrollRatio: (ratio: number) => void;
  onView: (view: EditorView | null) => void;
  /** Returns the asset key for the embedded image, or null to skip. */
  onPasteImage: (base64: string, ext: string) => Promise<string | null>;
}

const editorTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "14.5px",
    backgroundColor: "transparent",
    color: "var(--fg)",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.65",
    padding: "18px 20px 40vh",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--muted)",
    borderRight: "1px solid var(--border)",
    paddingLeft: "10px",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--accent) 6%, transparent)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--fg)",
  },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--accent) 24%, transparent)",
  },
  ".cm-cursor": {
    borderLeftColor: "var(--accent)",
    borderLeftWidth: "2px",
  },
  ".cm-selectionMatch": {
    backgroundColor: "color-mix(in srgb, var(--accent) 18%, transparent)",
  },
  // Search / replace panel (Ctrl+F), matched to the app theme. The panel
  // element carries both "cm-panel" and "cm-search" classes, and its close
  // button has no class at all — hence the [name=close] selector.
  ".cm-panels": {
    backgroundColor: "var(--bg-raised)",
    color: "var(--fg)",
    borderBottom: "1px solid var(--border)",
  },
  ".cm-panel.cm-search": {
    position: "relative",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px 8px",
    padding: "10px 44px 10px 14px",
    fontSize: "12.5px",
    fontFamily: "var(--font-ui)",
  },
  // Flex layout handles the wrapping; the hard <br> would break alignment.
  ".cm-panel.cm-search br": {
    display: "none",
  },
  ".cm-panel.cm-search input.cm-textfield": {
    backgroundColor: "var(--bg)",
    color: "var(--fg)",
    border: "1px solid var(--border)",
    borderRadius: "6px",
    height: "28px",
    width: "230px",
    padding: "0 8px",
    fontFamily: "var(--font-mono)",
    fontSize: "12.5px",
  },
  ".cm-panel.cm-search input.cm-textfield:focus": {
    outline: "none",
    borderColor: "var(--accent)",
  },
  ".cm-panel.cm-search input.cm-textfield::placeholder": {
    color: "var(--muted)",
  },
  ".cm-panel.cm-search button.cm-button": {
    backgroundColor: "var(--bg-raised)",
    color: "var(--fg)",
    border: "1px solid var(--border)",
    borderRadius: "6px",
    height: "28px",
    padding: "0 12px",
    fontFamily: "var(--font-ui)",
    fontSize: "12.5px",
    cursor: "pointer",
  },
  ".cm-panel.cm-search button.cm-button:hover": {
    backgroundColor: "var(--accent-soft)",
    borderColor: "var(--accent)",
  },
  ".cm-panel.cm-search label": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    color: "var(--fg-soft)",
    fontSize: "12.5px",
    cursor: "pointer",
    userSelect: "none",
  },
  ".cm-panel.cm-search input[type=checkbox]": {
    accentColor: "var(--accent)",
    margin: "0",
  },
  ".cm-panel.cm-search button[name=close]": {
    position: "absolute",
    top: "8px",
    right: "10px",
    width: "24px",
    height: "24px",
    padding: "0",
    border: "none",
    borderRadius: "6px",
    backgroundColor: "transparent",
    color: "var(--muted)",
    fontSize: "16px",
    lineHeight: "24px",
    textAlign: "center",
    cursor: "pointer",
  },
  ".cm-panel.cm-search button[name=close]:hover": {
    backgroundColor: "var(--accent-soft)",
    color: "var(--fg)",
  },
});

const markdownHighlight = HighlightStyle.define([
  { tag: t.heading, fontWeight: "700", color: "var(--heading)" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through", color: "var(--muted)" },
  { tag: t.link, color: "var(--accent)", textDecoration: "underline" },
  { tag: t.url, color: "var(--accent)" },
  { tag: t.monospace, color: "var(--code)" },
  { tag: t.quote, color: "var(--fg-soft)", fontStyle: "italic" },
  { tag: [t.processingInstruction, t.bracket, t.punctuation], color: "var(--muted)" },
]);

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

export default function Editor(props: EditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const callbacks = useRef(props);
  callbacks.current = props;

  useEffect(() => {
    if (!hostRef.current) return;

    const view = new EditorView({
      doc: props.initialDoc,
      parent: hostRef.current,
      extensions: [
        history(),
        placeholder("Start writing in Markdown…"),
        search({ top: true }),
        keymap.of([
          { key: "Mod-b", run: view => runFormatAction(view, "bold") },
          { key: "Mod-i", run: view => runFormatAction(view, "italic") },
          ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab,
        ]),
        markdown({ base: markdownLanguage, codeLanguages: languages }),
        EditorView.lineWrapping,
        editorTheme,
        syntaxHighlighting(markdownHighlight),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            callbacks.current.onChange(update.state.doc.toString());
          }
          if (update.docChanged || update.selectionSet) {
            const head = update.state.selection.main.head;
            const line = update.state.doc.lineAt(head);
            callbacks.current.onCursor({ ln: line.number, col: head - line.from + 1 });
          }
        }),
        EditorView.domEventHandlers({
          paste(event: ClipboardEvent): boolean {
            const items = event.clipboardData?.items;
            if (!items) return false;
            for (const item of items) {
              if (!item.type.startsWith("image/")) continue;
              const file = item.getAsFile();
              if (!file) continue;
              event.preventDefault();
              const ext = IMAGE_EXTENSIONS[file.type] ?? "png";
              const reader = new FileReader();
              reader.onload = () => {
                const dataUrl = String(reader.result ?? "");
                const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
                void callbacks.current
                  .onPasteImage(base64, ext)
                  .then((key) => {
                    if (!key) return;
                    const snippet = `![](${key})`;
                    const range = view.state.selection.main;
                    view.dispatch({
                      changes: { from: range.from, to: range.to, insert: snippet },
                      selection: { anchor: range.from + snippet.length },
                    });
                    view.focus();
                  });
              };
              reader.readAsDataURL(file);
              return true;
            }
            return false;
          },
        }),
      ],
    });

    viewRef.current = view;
    callbacks.current.onView(view);

    const onScroll = () => {
      const el = view.scrollDOM;
      const max = el.scrollHeight - el.clientHeight;
      callbacks.current.onScrollRatio(max > 0 ? el.scrollTop / max : 0);
    };
    view.scrollDOM.addEventListener("scroll", onScroll);

    const focusFrame = requestAnimationFrame(() => view.focus());

    return () => {
      cancelAnimationFrame(focusFrame);
      view.scrollDOM.removeEventListener("scroll", onScroll);
      viewRef.current = null;
      callbacks.current.onView(null);
      view.destroy();
    };
    // Editor is remounted via key when the document changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <div ref={hostRef} className="editor-host" />;
}
