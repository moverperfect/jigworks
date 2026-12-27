import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { Problem } from "../../src/shared/check-report.ts";
import { ApiError, readFile, toApiError, writeFile } from "./api";
import type { FileEditor } from "./editor";
import { setLeaveGuard } from "./router";

/** The file being shown in the editor, or on its way there. */
export type OpenedFile =
  | { path: string; status: "opening" | "open" }
  | { path: string; status: "failed"; error: ApiError };

/** Where to put the cursor in a file, with lines and columns from 1. */
export interface CursorTarget {
  line: number | null;
  column: number | null;
}

export interface OpenFile {
  /** Where the editor goes on the page. */
  editorHost: RefObject<HTMLDivElement | null>;
  opened: OpenedFile | null;
  /** Whether the open file has unsaved changes. */
  dirty: boolean;
  saving: boolean;
  /** Whether the open file was saved since it opened. */
  saved: boolean;
  saveError: ApiError | null;
  /** Opens a file once any save in progress is done, asking first if the open file has unsaved changes. */
  open(path: string, cursor?: CursorTarget): Promise<void>;
  /** Saves the open file, asking first if someone else changed it since it was read. */
  save(): Promise<void>;
  /** Reads the open file again, such as after a Turn, unless it has unsaved changes. */
  reload(): Promise<void>;
}

/**
 * The file open in the editor: opening it, saving it with Save, Ctrl+S or
 * Cmd+S, and asking before unsaved changes are lost. A change to `problems`
 * goes to the editor's diagnostics, and `onSaved` hears of each save. While
 * `locked`, as during a Turn, the editor is read-only and Ctrl+S does nothing.
 */
export function useOpenFile(
  id: string,
  { problems, onSaved, locked }: { problems: readonly Problem[] | undefined; onSaved(): void; locked: boolean },
): OpenFile {
  const editorHost = useRef<HTMLDivElement>(null);
  const editor = useRef<FileEditor | null>(null);
  // Settles once the editor is on the page, or the page has gone.
  const loading = useRef<Promise<void>>(Promise.resolve());
  const [opened, setOpened] = useState<OpenedFile | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<ApiError | null>(null);
  const openRequest = useRef(0);
  // The path last asked for, which may be the open file's again while another waits for a save.
  const wanted = useRef<string | null>(null);
  // The open file's text as this page last read or saved it.
  const stored = useRef("");
  // Saves run one after another, and opening a file waits for them.
  const saves = useRef<Promise<void>>(Promise.resolve());
  // How often the Developer chose not to save over a changed file, which answers for the saves already waiting too.
  const declined = useRef(0);

  // As they are once the editor has loaded, not when it started to.
  const latest = useRef({ problems, locked });
  latest.current = { problems, locked };
  const loadEditor = async () => {
    const { createFileEditor } = await import("./editor");
    // The page has gone, or another load got here first.
    if (!editorHost.current || editor.current) return;
    editor.current = createFileEditor(editorHost.current, setDirty);
    if (latest.current.problems) editor.current.showProblems(latest.current.problems);
    editor.current.setReadOnly(latest.current.locked);
  };
  // The editor is over half the page's code and hidden until "See the code", so it loads once the page is up.
  useEffect(() => {
    loading.current = loadEditor();
    // Opening a file tries again, and says if that fails too.
    loading.current.catch(() => {});
    return () => {
      editor.current?.destroy();
      editor.current = null;
    };
  }, []);

  useEffect(() => {
    if (problems) editor.current?.showProblems(problems);
  }, [problems]);

  useEffect(() => {
    editor.current?.setReadOnly(locked);
  }, [locked]);

  async function open(path: string, cursor?: CursorTarget) {
    // So the click shows while the editor is still on its way.
    if (!editor.current) setOpened({ path, status: "opening" });
    try {
      await (loading.current = loading.current.catch(loadEditor));
    } catch {
      setOpened({ path, status: "failed", error: new ApiError("The editor didn't load. Try again, or reload the page.", 0) });
      return;
    }
    const current = editor.current;
    if (!current) return;
    wanted.current = path;
    if (path === current.path()) {
      if (cursor) current.moveTo(cursor.line, cursor.column);
      return;
    }
    const request = ++openRequest.current;
    // A save in progress finishes first, so its outcome is shown with its own file.
    await saves.current;
    if (request !== openRequest.current || wanted.current !== path || editor.current !== current) return;
    const openPath = current.path();
    if (openPath !== null && current.isDirty() && !confirm(`${openPath} has unsaved changes. Discard them and open ${path}?`)) {
      return;
    }

    current.close();
    setSaved(false);
    setSaveError(null);
    setOpened({ path, status: "opening" });
    try {
      const text = await readFile(id, path);
      if (request !== openRequest.current || editor.current !== current) return;
      current.open(path, text);
      stored.current = text;
      // Show the editor before moving to the problem, so it can scroll and take focus.
      flushSync(() => setOpened({ path, status: "open" }));
      if (cursor) current.moveTo(cursor.line, cursor.column);
    } catch (caught) {
      if (request !== openRequest.current) return;
      setOpened({ path, status: "failed", error: toApiError(caught) });
    }
  }

  async function reload() {
    const current = editor.current;
    const path = current?.path() ?? null;
    if (!current || path === null || current.isDirty()) return;
    // Opening another file in the meantime wins.
    const request = openRequest.current;
    const stillOpen = () => request === openRequest.current && editor.current === current && current.path() === path;
    try {
      const text = await readFile(id, path);
      // Edits made while it loaded are kept.
      if (!stillOpen() || current.isDirty()) return;
      stored.current = text;
      if (current.replace(text)) setSaved(false);
    } catch (caught) {
      const error = toApiError(caught);
      // While the platform can't be reached, the file stays as it was.
      if (!stillOpen() || error.canRetry) return;
      // Such as the Agent having deleted it.
      current.close();
      setSaved(false);
      setOpened({ path, status: "failed", error });
    }
  }

  function save(): Promise<void> {
    const before = declined.current;
    saves.current = saves.current.then(() => (before === declined.current ? saveOnce() : undefined));
    return saves.current;
  }

  async function saveOnce() {
    const current = editor.current;
    const path = current?.path() ?? null;
    if (!current || path === null || !current.isDirty()) return;
    const { doc, text } = current.snapshot();
    setSaving(true);
    try {
      // A Turn started from another tab, or a save there, may have changed the file under these edits.
      const now = await readFile(id, path).catch((caught: unknown) => (toApiError(caught).status === 404 ? null : Promise.reject(caught)));
      // The Developer left the page meanwhile, without their edits.
      if (editor.current !== current) return;
      if (now !== stored.current && now !== text) {
        const question = `${path} has been changed or deleted somewhere else since you opened it. Save your version over it?`;
        if (!confirm(question)) {
          declined.current += 1;
          return;
        }
      }
      await writeFile(id, path, text);
      stored.current = text;
      current.markSaved(path, doc);
      setSaved(true);
      setSaveError(null);
      onSaved();
    } catch (caught) {
      setSaveError(toApiError(caught));
    } finally {
      setSaving(false);
    }
  }

  // Ctrl+S or Cmd+S saves from anywhere on the page, not only the editor.
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return;
    event.preventDefault();
    if (!locked) void save();
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  // Ask before unsaved changes are lost by leaving the page.
  useEffect(() => {
    if (!dirty) return;
    const path = editor.current?.path();
    const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    const removeGuard = setLeaveGuard(() => confirm(`${path} has unsaved changes. Leave without saving them?`));
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      removeGuard();
    };
  }, [dirty]);

  return { editorHost, opened, dirty, saving, saved, saveError, open, save, reload };
}
