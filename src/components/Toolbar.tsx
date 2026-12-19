import { useEffect, useRef, useState } from "react";
import {
  Bold, ChevronDown, Code, Columns2, Eye, FilePlus2, FolderOpen, Heading1, Heading2,
  Heading3, ImagePlus, Italic, Link2, List, ListChecks, ListOrdered, Minus, Moon,
  Pencil, Quote, Save, SquareCode, Strikethrough, Sun, Table2, WandSparkles,
  type LucideIcon,
} from "lucide-react";
/**
 * Top toolbar: file operations, formatting actions, view mode and theme.
 */

import type { Theme, ViewMode } from "../lib/types";

export type ToolbarAction =
  | "openNew"
  | "new"
  | "open"
  | "save"
  | "saveAs"
  | "exportMd"
  | "exportHtml"
  | "image"
  | "fileAssoc"
  | "format"
  | "bold"
  | "italic"
  | "strike"
  | "codeInline"
  | "codeBlock"
  | "h1"
  | "h2"
  | "h3"
  | "quote"
  | "ul"
  | "ol"
  | "task"
  | "link"
  | "table"
  | "hr";

interface ToolbarProps {
  fileName: string;
  dirty: boolean;
  onAction: (id: ToolbarAction) => void;
  mode: ViewMode;
  onModeChange: (mode: ViewMode) => void;
  theme: Theme;
  onThemeToggle: () => void;
}


const files: [ToolbarAction, string, string?][] = [
  ["new", "New document", "Ctrl+N"],
  ["open", "Open…", "Ctrl+O"],
  ["openNew", "Open in new window…", "Ctrl+Shift+O"],
  ["save", "Save", "Ctrl+S"],
  ["saveAs", "Save as…", "Ctrl+Shift+S"],
  ["exportMd", "Export Markdown…"],
  ["exportHtml", "Export HTML…"],
  ["fileAssoc", "File associations…"],
];

const groups: [ToolbarAction, string, LucideIcon][][] = [
  [["h1", "Heading 1", Heading1], ["h2", "Heading 2", Heading2], ["h3", "Heading 3", Heading3]],
  [["bold", "Bold", Bold], ["italic", "Italic", Italic], ["strike", "Strikethrough", Strikethrough]],
  [["quote", "Blockquote", Quote], ["ul", "Bullet list", List], ["ol", "Numbered list", ListOrdered], ["task", "Task list", ListChecks]],
  [["codeInline", "Inline code", Code], ["codeBlock", "Code block", SquareCode]],
  [["link", "Link", Link2], ["image", "Insert image", ImagePlus], ["table", "Table", Table2], ["hr", "Horizontal rule", Minus]],
];

const modes: [ViewMode, string, LucideIcon][] = [
  ["edit", "Edit", Pencil], ["split", "Split", Columns2], ["preview", "Preview", Eye],
];

export default function Toolbar({ fileName, dirty, onAction, mode, onModeChange, theme, onThemeToggle }: ToolbarProps) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!menu.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const toggle = theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
  return (
    <header className="toolbar">
      <div className="document-bar">
        <div className="file-actions">
          <div ref={menu} className="file-menu">
            <button ref={trigger} aria-expanded={open} onClick={() => setOpen(!open)}>File <ChevronDown size={14} /></button>
            {open && <div className="file-list">
              {files.map(([id, label, shortcut]) => (
                <button key={id} onClick={() => { setOpen(false); onAction(id); }}>
                  {label}<kbd>{shortcut}</kbd>
                </button>
              ))}
            </div>}
          </div>
          <button title="New document (Ctrl+N)" aria-label="New document" onClick={() => onAction("new")}><FilePlus2 /></button>
          <button title="Open (Ctrl+O)" aria-label="Open" onClick={() => onAction("open")}><FolderOpen /></button>
          <button className="save" title="Save (Ctrl+S)" onClick={() => onAction("save")}><Save />Save</button>
        </div>
        <strong className="filename" title={fileName}>{dirty && <i aria-label="Unsaved changes" />}{fileName}</strong>
        <div className="view-actions">
          <div className="modes" role="group" aria-label="View mode">
            {modes.map(([id, label, Icon]) => (
              <button key={id} aria-label={label} title={label} aria-pressed={mode === id} onClick={() => onModeChange(id)}>
                <Icon /><span>{label}</span>
              </button>
            ))}
          </div>
          <button title={toggle} aria-label={toggle} onClick={onThemeToggle}>{theme === "dark" ? <Sun /> : <Moon />}</button>
        </div>
      </div>
      {mode !== "preview" && <div className="format-bar" role="group" aria-label="Formatting">
        {groups.map(group => <div key={group[0][0]}>
          {group.map(([id, label, Icon]) => (
            <button key={id} title={id === "bold" ? "Bold (Ctrl+B)" : id === "italic" ? "Italic (Ctrl+I)" : label} aria-label={label} onMouseDown={e => e.preventDefault()} onClick={() => onAction(id)}><Icon /></button>
          ))}
        </div>)}
        <button title="Format document (Ctrl+Shift+F)" onClick={() => onAction("format")}><WandSparkles />Format</button>
      </div>}
    </header>
  );
}
