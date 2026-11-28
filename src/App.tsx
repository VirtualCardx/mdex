/**
 * mdex — desktop markdown editor for the .mdex archive format.
 *
 * Owns document state and wires the Rust backend (open/save/add-asset) to the
 * editor, preview, toolbar and status bar. Also handles global shortcuts,
 * unsaved-change confirmation, drag & drop and window close interception.
 */

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { ask } from "@tauri-apps/plugin-dialog";
import Editor from "./components/Editor";
import Preview from "./components/Preview";
import Toolbar, { type ToolbarAction } from "./components/Toolbar";
import StatusBar from "./components/StatusBar";
import {
  addAsset,
  addAssetBytes,
  exportHtml,
  exportMarkdown,
  fileAssociationsRegistered,
  getStartupFile,
  importMarkdown,
  newDocument,
  openMdex,
  openInNewWindow,
  pickDocumentToOpen,
  pickImageToAdd,
  pickSaveTarget,
  pickSaveTargetAs,
  registerFileAssociations,
  saveDocument,
  unregisterFileAssociations,
} from "./lib/api";
import { assetUrl, loadMarkdownRenderer, type MarkdownRenderer } from "./lib/markdown";
import { insertImageRef, runFormatAction } from "./lib/actions";
import { formatMarkdown } from "./lib/format";
import { THEME_BACKGROUND, loadTheme, saveTheme } from "./lib/settings";
import type { CursorInfo, DocumentPayload, Theme, ViewMode } from "./lib/types";

type SaveChoice = "saved" | "discard" | "cancel";

/** Upper bound on the hidden-until-ready startup (see `revealWindow`). */
const STARTUP_REVEAL_TIMEOUT_MS = 1500;

/** Styles for a standalone HTML export: the page chrome plus the code-theme
 * and KaTeX stylesheets the app itself renders with. */
const exportHtmlCss = (highlightCss: string, katexCss: string) => `
:root { color-scheme: light dark; }
body { margin: 0; font-family: -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  background: #ffffff; color: #1f2328; line-height: 1.7; }
article { max-width: 820px; margin: 0 auto; padding: 48px 24px 120px; }
h1, h2, h3, h4 { line-height: 1.3; margin: 1.4em 0 0.6em; }
pre { background: #0d1117; color: #e6edf3; padding: 14px 16px; border-radius: 8px; overflow: auto; }
code { font-family: Consolas, "Cascadia Code", monospace; font-size: 0.92em; }
:not(pre) > code { background: rgba(127,127,127,.15); padding: 2px 5px; border-radius: 4px; }
blockquote { margin: 1em 0; padding: 2px 16px; border-left: 4px solid #b6b8c2; color: #59636e; }
table { border-collapse: collapse; margin: 1em 0; }
th, td { border: 1px solid #d8dee4; padding: 6px 12px; }
img { max-width: 100%; border-radius: 6px; }
.katex-display { overflow-x: auto; overflow-y: hidden; }
${highlightCss}
/* KaTeX fonts are not bundled into the export; the CSS falls back to
   Times New Roman / serif for glyphs it cannot find. */
${katexCss}
`;

export default function App() {
  const [doc, setDoc] = useState<DocumentPayload | null>(null);
  const [markdown, setMarkdown] = useState("");
  const [dirty, setDirty] = useState(false);
  const [docId, setDocId] = useState("initial");
  const [theme, setTheme] = useState<Theme>(loadTheme);
  const [mode, setMode] = useState<ViewMode>("split");
  const [cursor, setCursor] = useState<CursorInfo>({ ln: 1, col: 1 });
  const [message, setMessage] = useState("");
  const [editorWidth, setEditorWidth] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  // Startup: the native window is created hidden so the user never sees the
  // unpainted window or an unthemed frame. It is revealed once the first
  // real frame is ready: startup file loaded and the deferred preview caught
  // up (see `ready` below and `revealWindow`). The markdown renderer is
  // loaded only after the reveal, so the preview starts empty.
  const [startupDone, setStartupDone] = useState(false);
  const [renderer, setRenderer] = useState<MarkdownRenderer | null>(null);

  const viewRef = useRef<EditorView | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLDivElement | null>(null);
  const messageTimer = useRef<number | null>(null);

  const fileName = doc?.fileName ?? "Untitled.mdex";
  const assetCount = doc?.assetKeys.length ?? 0;

  // Mirror the latest state for listeners registered once.
  const latest = useRef({ markdown, dirty, fileName });
  latest.current = { markdown, dirty, fileName };

  const flash = useCallback((text: string) => {
    setMessage(text);
    if (messageTimer.current !== null) window.clearTimeout(messageTimer.current);
    messageTimer.current = window.setTimeout(() => setMessage(""), 4000);
  }, []);

  /** Keep the status-bar asset count in sync after an embed. */
  const trackAsset = useCallback((key: string) => {
    setDoc((prev) =>
      prev && !prev.assetKeys.includes(key)
        ? { ...prev, assetKeys: [...prev.assetKeys, key] }
        : prev,
    );
  }, []);

  const applyPayload = useCallback((payload: DocumentPayload) => {
    setDoc(payload);
    setMarkdown(payload.markdown);
    setDirty(false);
    setDocId(`doc-${payload.path ?? "untitled"}-${Date.now()}`);
  }, []);

  /** Replace the editor text with `next` using the smallest possible
   * change so the cursor and undo history survive (CodeMirror maps the
   * selection through the edit). */
  const applyEditorDiff = useCallback((view: EditorView, next: string) => {
    const cur = view.state.doc.toString();
    if (cur === next) return;
    let start = 0;
    const min = Math.min(cur.length, next.length);
    while (start < min && cur[start] === next[start]) start += 1;
    let endCur = cur.length;
    let endNext = next.length;
    while (endCur > start && endNext > start && cur[endCur - 1] === next[endNext - 1]) {
      endCur -= 1;
      endNext -= 1;
    }
    view.dispatch({
      changes: { from: start, to: endCur, insert: next.slice(start, endNext) },
    });
  }, []);

  /** After a successful save: refresh document state in place without
   * remounting the editor (a fresh `key` would reset the cursor, history
   * and scroll position). The editor text is only touched when the backend
   * rewrote it — e.g. a .md → .mdex Save As pulls external images in and
   * rewrites the references — and even then via the minimal diff above. */
  const applySaveResult = useCallback(
    (payload: DocumentPayload) => {
      setDoc(payload);
      const view = viewRef.current;
      if (view && payload.markdown !== latest.current.markdown) {
        applyEditorDiff(view, payload.markdown);
        setMarkdown(payload.markdown);
      }
      // applyEditorDiff fires onChange, which marks the document dirty;
      // everything it changed is already persisted, so clear it last.
      setDirty(false);
    },
    [applyEditorDiff],
  );

  /** Format the whole document with Prettier. The diff-based replacement
   * keeps cursor and undo history intact (Ctrl+Z reverts the formatting). */
  const handleFormat = useCallback(async () => {
    const view = viewRef.current;
    if (!view) return;
    try {
      const next = await formatMarkdown(view.state.doc.toString());
      if (next === view.state.doc.toString()) {
        flash("Already formatted");
        return;
      }
      applyEditorDiff(view, next);
      setMarkdown(next);
      setDirty(true);
      flash("Formatted");
    } catch (error) {
      flash(`Format failed: ${String(error)}`);
    }
  }, [applyEditorDiff, flash]);

  /** Save the document; `as` forces the save-as dialog. Returns true on success.
   *
   * A direct save keeps the format of the file the document came from
   * (`.mdex` archive or plain `.md`); Save As offers both formats, with the
   * current one preselected. */
  const doSave = useCallback(
    async (saveAs = false): Promise<boolean> => {
      try {
        const currentPath = doc?.path ?? null;
        let target: string | null = currentPath;
        if (saveAs || !target) {
          const isPlainMd = /\.md$/i.test(currentPath ?? "");
          const defaultName = currentPath
            ? fileName
            : fileName.endsWith(".mdex")
              ? fileName
              : `${fileName.replace(/\.mdex?$/, "")}.mdex`;
          const filters = isPlainMd
            ? [
                { name: "Markdown", extensions: ["md"] },
                { name: "mdex documents", extensions: ["mdex"] },
              ]
            : [
                { name: "mdex documents", extensions: ["mdex"] },
                { name: "Markdown", extensions: ["md"] },
              ];
          target = await pickSaveTargetAs(filters, defaultName);
          if (!target) return false;
        }
        const payload = await saveDocument(target, latest.current.markdown);
        applySaveResult(payload);
        flash(`Saved ${payload.fileName}`);
        return true;
      } catch (error) {
        flash(`Save failed: ${String(error)}`);
        return false;
      }
    },
    [applySaveResult, doc, fileName, flash],
  );

  /** Confirm unsaved changes. Resolves what should happen next. */
  const ensureSaved = useCallback(async (): Promise<SaveChoice> => {
    if (!latest.current.dirty) return "discard";
    const save = await ask(
      `"${latest.current.fileName}" has unsaved changes. Save before continuing?`,
      {
        title: "Unsaved changes",
        kind: "warning",
        okLabel: "Save",
        cancelLabel: "Discard",
      },
    );
    if (!save) return "discard";
    return (await doSave(false)) ? "saved" : "cancel";
  }, [doSave]);

  const handleNew = useCallback(async () => {
    if ((await ensureSaved()) === "cancel") return;
    applyPayload(await newDocument());
  }, [applyPayload, ensureSaved]);

  const openPath = useCallback(
    async (path: string) => {
      try {
        const payload = path.toLowerCase().endsWith(".md")
          ? await importMarkdown(path)
          : await openMdex(path);
        applyPayload(payload);
        flash(`Opened ${payload.fileName}`);
      } catch (error) {
        flash(`Open failed: ${String(error)}`);
      }
    },
    [applyPayload, flash],
  );

  const handleOpenDialog = useCallback(async () => {
    if ((await ensureSaved()) === "cancel") return;
    const path = await pickDocumentToOpen();
    if (path) await openPath(path);
  }, [ensureSaved, openPath]);

  /** Open a document in its own window; the current one is left untouched. */
  const handleOpenInNewWindow = useCallback(async () => {
    const path = await pickDocumentToOpen();
    if (!path) return;
    try {
      await openInNewWindow(path);
    } catch (error) {
      flash(`Open failed: ${String(error)}`);
    }
  }, [flash]);

  const insertAssetFromDisk = useCallback(
    async (filePath: string) => {
      try {
        const key = await addAsset(filePath);
        const alt = filePath.split(/[\\/]/).pop() ?? "image";
        setDirty(true);
        trackAsset(key);
        if (viewRef.current) insertImageRef(viewRef.current, key, alt);
        flash(`Embedded ${key}`);
      } catch (error) {
        flash(`Embed failed: ${String(error)}`);
      }
    },
    [flash, trackAsset],
  );

  const handleInsertImage = useCallback(async () => {
    const path = await pickImageToAdd();
    if (path) await insertAssetFromDisk(path);
  }, [insertAssetFromDisk]);

  const handlePasteImage = useCallback(
    async (base64: string, ext: string): Promise<string | null> => {
      try {
        const key = await addAssetBytes(`pasted-image.${ext}`, base64);
        setDirty(true);
        trackAsset(key);
        return key;
      } catch (error) {
        flash(`Paste failed: ${String(error)}`);
        return null;
      }
    },
    [flash, trackAsset],
  );

  const handleExportMd = useCallback(async () => {
    const base = fileName.replace(/\.mdex$/, "");
    const target = await pickSaveTarget(["md"], "Markdown", `${base || "document"}.md`);
    if (!target) return;
    try {
      await exportMarkdown(target, latest.current.markdown);
      flash(`Exported ${target}`);
    } catch (error) {
      flash(`Export failed: ${String(error)}`);
    }
  }, [fileName, flash]);

  const handleExportHtml = useCallback(async () => {
    const base = fileName.replace(/\.mdex$/, "");
    const target = await pickSaveTarget(["html"], "HTML", `${base || "document"}.html`);
    if (!target) return;
    try {
      const { renderMarkdown, HIGHLIGHT_CSS, KATEX_CSS } = await loadMarkdownRenderer();
      let html = renderMarkdown(latest.current.markdown);
      const keys = doc?.assetKeys ?? [];
      for (const key of keys) {
        try {
          const response = await fetch(assetUrl(key));
          if (!response.ok) continue;
          const blob = await response.blob();
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          });
          html = html.split(assetUrl(key)).join(dataUrl);
        } catch {
          // Keep the protocol URL if the asset cannot be inlined.
        }
      }
      const title = doc?.meta.title ?? fileName;
      const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title.replace(/[<>&]/g, "")}</title>
<style>${exportHtmlCss(HIGHLIGHT_CSS, KATEX_CSS)}</style>
</head>
<body><article>${html}</article></body>
</html>`;
      await exportHtml(target, page);
      flash(`Exported ${target}`);
    } catch (error) {
      flash(`Export failed: ${String(error)}`);
    }
  }, [doc, fileName, flash]);

  /** Register/unregister mdex as the default .md/.mdex handler. */
  const handleFileAssoc = useCallback(async () => {
    try {
      const registered = await fileAssociationsRegistered();
      const confirm = await ask(
        registered
          ? "mdex is currently registered for .mdex / .md files.\n\nRemove the registration?"
          : "Register mdex as the default app for .mdex and .md files?\n\nWindows may ask you to confirm in Settings when another app already owns .md.",
        {
          title: "File association",
          kind: registered ? "warning" : "info",
          okLabel: registered ? "Remove" : "Register",
          cancelLabel: "Cancel",
        },
      );
      if (!confirm) return;
      await (registered ? unregisterFileAssociations() : registerFileAssociations());
      flash(registered ? "File association removed" : "Registered for .mdex / .md");
    } catch (error) {
      flash(`File association failed: ${String(error)}`);
    }
  }, [flash]);

  // Stable handler registry for once-registered listeners.
  const handlers = useRef({
    newDoc: handleNew,
    open: handleOpenDialog,
    openNew: handleOpenInNewWindow,
    save: () => doSave(false),
    saveAs: () => doSave(true),
    format: handleFormat,
  });
  handlers.current = {
    newDoc: handleNew,
    open: handleOpenDialog,
    openNew: handleOpenInNewWindow,
    save: () => doSave(false),
    saveAs: () => doSave(true),
    format: handleFormat,
  };

  // Global shortcuts.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "s" && !event.shiftKey) {
        event.preventDefault();
        void handlers.current.save();
      } else if (key === "s" && event.shiftKey) {
        event.preventDefault();
        void handlers.current.saveAs();
      } else if (key === "o" && event.shiftKey) {
        event.preventDefault();
        void handlers.current.openNew();
      } else if (key === "o") {
        event.preventDefault();
        void handlers.current.open();
      } else if (key === "n") {
        event.preventDefault();
        void handlers.current.newDoc();
      } else if (key === "f" && event.shiftKey) {
        event.preventDefault();
        void handlers.current.format();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Confirm unsaved changes before closing the window.
  useEffect(() => {
    const win = getCurrentWindow();
    const promise = win.onCloseRequested(async (event) => {
      if (!latest.current.dirty) {
        await win.destroy();
        return;
      }
      event.preventDefault();
      const choice = await ensureSaved();
      if (choice !== "cancel") await win.destroy();
    });
    return () => {
      void promise.then((unlisten) => unlisten());
    };
  }, [ensureSaved]);

  // Drag & drop: open .mdex/.md files, embed dropped images.
  useEffect(() => {
    const webview = getCurrentWebview();
    const promise = webview.onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === "enter") {
        setDragOver(payload.paths.length > 0);
      } else if (payload.type === "over") {
        setDragOver(true);
      } else {
        setDragOver(false);
      }
      if (payload.type !== "drop") return;
      const paths = payload.paths;
      const docPath = paths.find((p) => /\.(mdex|md)$/i.test(p));
      if (docPath) {
        void (async () => {
          if ((await ensureSaved()) === "cancel") return;
          await openPath(docPath);
        })();
        return;
      }
      for (const path of paths) {
        if (/\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(path)) {
          void insertAssetFromDisk(path);
        }
      }
    });
    return () => {
      void promise.then((unlisten) => unlisten());
    };
  }, [ensureSaved, insertAssetFromDisk, openPath]);

  // Reflect document state in the native window title.
  useEffect(() => {
    void getCurrentWindow()
      .setTitle(`${dirty ? "\u25CF " : ""}${fileName} \u2014 mdex`)
      .catch(() => undefined);
  }, [dirty, fileName]);

  // Persist the theme choice so the next launch starts in the same mode.
  useEffect(() => {
    saveTheme(theme);
  }, [theme]);

  // The editor pane is only hidden (not unmounted) in preview mode, so make
  // CodeMirror re-measure and take focus back when it becomes visible again.
  useEffect(() => {
    if (mode === "preview") return;
    viewRef.current?.requestMeasure();
    viewRef.current?.focus();
  }, [mode]);

  // Startup, part 1: open the launch file, if any, while the window is still
  // hidden; `startupDone` gates the reveal below.
  useEffect(() => {
    void (async () => {
      try {
        const path = await getStartupFile();
        if (path) await openPath(path);
      } catch (error) {
        flash(`Open failed: ${String(error)}`);
      } finally {
        setStartupDone(true);
      }
    })();
  }, [flash, openPath]);

  // Keep the native surface behind the webview in the theme color, so the
  // first visible frame (and any later resize) never flashes another color.
  useEffect(() => {
    void getCurrentWebviewWindow()
      .setBackgroundColor(THEME_BACKGROUND[theme])
      .catch(() => undefined);
  }, [theme]);

  const shownRef = useRef(false);
  const revealWindow = useCallback(() => {
    if (shownRef.current) return;
    shownRef.current = true;
    void getCurrentWindow()
      .show()
      // Let the timeout fallback retry if the IPC call failed.
      .catch(() => {
        shownRef.current = false;
      });
    // Only now load the markdown pipeline: parsing its ~1.3 MB chunk on the
    // main thread would delay the first frame. The preview fills in as soon
    // as the chunk arrives (exports await the same loader).
    void loadMarkdownRenderer()
      .then((module) => setRenderer(() => module.renderMarkdown))
      .catch(() => undefined);
  }, []);

  // Render pipeline: defer heavy markdown rendering while typing.
  const deferred = useDeferredValue(markdown);
  const html = useMemo(
    () => (renderer && deferred ? renderer(deferred) : ""),
    [renderer, deferred],
  );
  // The window is safe to show once the launch file produced a frame.
  const ready = startupDone && deferred === markdown;

  // Startup, part 2: reveal the window once that frame is actually painted
  // (two animation frames: the first callback runs before the paint, the
  // second after it), so the first visible frame is the finished UI. A
  // timeout reveals it regardless so a slow or failing load can never leave
  // the app invisible.
  useEffect(() => {
    if (!ready) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(revealWindow);
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [ready, revealWindow]);

  useEffect(() => {
    const timer = window.setTimeout(revealWindow, STARTUP_REVEAL_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [revealWindow]);

  const words = useMemo(
    () => markdown.split(/\s+/).filter((w) => w.length > 0).length,
    [markdown],
  );

  const handleAction = useCallback(
    (id: ToolbarAction) => {
      switch (id) {
        case "new":
          void handleNew();
          return;
        case "open":
          void handleOpenDialog();
          return;
        case "save":
          void doSave(false);
          return;
        case "saveAs":
          void doSave(true);
          return;
        case "format":
          void handleFormat();
          return;
        case "exportMd":
          void handleExportMd();
          return;
        case "exportHtml":
          void handleExportHtml();
          return;
        case "image":
          void handleInsertImage();
          return;
        case "fileAssoc":
          void handleFileAssoc();
          return;
        default:
          if (viewRef.current) runFormatAction(viewRef.current, id);
          return;
      }
    },
    [doSave, handleExportHtml, handleExportMd, handleFileAssoc, handleFormat,
      handleInsertImage, handleNew, handleOpenDialog],
  );

  // Divider drag: adjust editor pane width.
  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const container = mainRef.current;
    if (!container) return;
    const startX = event.clientX;
    const startWidth = viewRef.current?.scrollDOM.clientWidth ?? container.clientWidth / 2;
    const onMove = (moveEvent: PointerEvent) => {
      const delta = moveEvent.clientX - startX;
      const max = container.clientWidth - 300;
      setEditorWidth(Math.min(Math.max(300, startWidth + delta), Math.max(300, max)));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const syncPreviewScroll = (ratio: number) => {
    const el = previewRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    if (max > 0) el.scrollTop = ratio * max;
  };

  return (
    <div className="app" data-theme={theme}>
      <Toolbar
        onAction={handleAction}
        mode={mode}
        onModeChange={setMode}
        theme={theme}
        onThemeToggle={() => setTheme(theme === "dark" ? "light" : "dark")}
      />
      <div
        ref={mainRef}
        className={`main ${mode} ${dragOver ? "drag-over" : ""}`}
      >
        {/* Kept mounted while hidden in preview mode so the undo history survives. */}
        <div
          className="pane editor-pane"
          style={editorWidth !== null ? { width: `${editorWidth}px` } : undefined}
        >
          <Editor
            key={docId}
            initialDoc={markdown}
            onChange={(next) => {
              setMarkdown(next);
              setDirty(true);
            }}
            onCursor={setCursor}
            onScrollRatio={syncPreviewScroll}
            onView={(view) => {
              viewRef.current = view;
            }}
            onPasteImage={handlePasteImage}
          />
        </div>
        {mode === "split" && <div className="divider" onPointerDown={startResize} />}
        {mode !== "edit" && (
          <div className="pane">
            <Preview ref={previewRef} html={html} />
          </div>
        )}
        {dragOver && (
          <div className="drop-hint">
            Drop a <code>.mdex</code> file to open, or an image to embed
          </div>
        )}
      </div>
      <StatusBar
        fileName={fileName}
        filePath={doc?.path ?? null}
        dirty={dirty}
        cursor={cursor}
        words={words}
        chars={markdown.length}
        assets={assetCount}
        message={message}
      />
    </div>
  );
}
