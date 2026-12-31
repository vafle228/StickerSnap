import { create } from "zustand";
import { api, ApiError, call } from "../../../shared/api/client";
import type { Problem, Scene } from "../../../shared/api/types";
import { notifyProblem, problemText, toProblem } from "../../../shared/notify";
import { t } from "../../../shared/strings/ru";
import { discardDraft, drafts, type Draft } from "./drafts";
import { useEditor } from "./store";

/* Autosave (plan, «Автосохранение»): a second after the last edit the scene goes to the server
   with the revision it was based on. Saves go one at a time, so an export that needs the scene
   saved waits for the one on its way instead of racing it to a 409. A failed save shows one
   popup, «Не сохранено» stays in the header and a new try goes every 30 s (artboard 6, state 4).
   A revision someone else saved (409) is not retried: it would fail the same way forever. */

export const SAVE_DELAY_MS = 1000;
export const RETRY_MS = 30_000;

export type SaveState = "saved" | "saving" | "error";

interface SaveStatusState {
  state: SaveState;
  /** What the popover of «Не сохранено» says */
  detail?: string;
}

export const useSave = create<SaveStatusState>()(() => ({ state: "saved" }));

export interface Saved {
  revision: number;
  savedAt: string;
}

export interface AutosaveOptions {
  /** PUT /projects/{id}/scene; tests put a fake here */
  send?: (projectId: string, revision: number, scene: Scene) => Promise<Saved>;
  /** The scene is on the server: the project's cached copy follows, so reopening it shows it */
  onSaved?: (projectId: string, scene: Scene, saved: Saved) => void;
}

const sendScene = (id: string, revision: number, scene: Scene) =>
  call(
    api.PUT("/api/v1/projects/{id}/scene", { params: { path: { id } }, body: { revision, scene } }),
  );

let options: Required<AutosaveOptions> = { send: sendScene, onSaved: () => {} };
let queue: Promise<unknown> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;

function clearTimers() {
  clearTimeout(timer);
  clearTimeout(retry);
  timer = retry = undefined;
}

function showFailure(problem: Problem) {
  const conflict = problem.code === "revision_conflict";
  const { title, text } = problemText(problem);
  const detail = `${title}. ${conflict ? text : t("editor.save.retry")}`;
  useSave.setState({ state: "error", detail });
  clearTimeout(retry);
  if (!conflict) retry = setTimeout(() => void flushSave().catch(() => undefined), RETRY_MS);
}

function showStatus(id: string | undefined) {
  clearTimeout(retry);
  const draft = id ? drafts.get(id) : undefined;
  if (draft?.problem) showFailure(draft.problem);
  else useSave.setState({ state: draft ? "saving" : "saved", detail: undefined });
}

async function send(id: string, draft: Draft) {
  const { scene, revision } = draft;
  let saved: Saved;
  try {
    saved = await options.send(id, revision, scene);
  } catch (error) {
    if (drafts.get(id) !== draft) throw error;
    // Automatic retries keep one notification per project until its write succeeds.
    draft.toast ??= notifyProblem(error, { key: `autosave-${id}` });
    draft.problem = toProblem(error);
    if (useEditor.getState().projectId === id) showFailure(draft.problem);
    throw error;
  }
  if (drafts.get(id) !== draft) return saved.revision;
  draft.revision = saved.revision;
  draft.problem = undefined;
  if (draft.scene === scene) discardDraft(id);
  if (useEditor.getState().projectId === id) {
    useEditor.setState({ revision: saved.revision });
    showStatus(id);
  }
  options.onSaved(id, scene, saved);
  return saved.revision;
}

/** Join an outstanding write for this project. Only a newer edit needs another turn. */
async function saveDraft(id: string, draft: Draft): Promise<number> {
  if (useEditor.getState().projectId === id) {
    clearTimeout(timer);
    timer = undefined;
  }
  while (draft.saving) await draft.saving;
  if (drafts.get(id) !== draft) return draft.revision;
  if (draft.problem?.code === "revision_conflict")
    throw new ApiError(draft.problem.status, draft.problem);

  const next = queue.then(() => send(id, draft));
  queue = next.catch(() => undefined);
  draft.saving = next;
  try {
    return await next;
  } finally {
    draft.saving = undefined;
  }
}

/** Export and publish go by the saved revision of the project that requested the flush. */
export async function flushSave(): Promise<number> {
  const { projectId, revision } = useEditor.getState();
  if (!projectId) throw new Error("No project is open");
  const draft = drafts.get(projectId);
  return draft ? saveDraft(projectId, draft) : revision;
}

/** Forget removes the server's ID lookup. Even a save started by Back must finish first. */
export async function saveBeforeForget(id: string): Promise<boolean> {
  try {
    let draft = drafts.get(id);
    while (draft) {
      await saveDraft(id, draft);
      draft = drafts.get(id);
    }
    return true;
  } catch (error) {
    // An explicit user action needs feedback even if the original toast was dismissed.
    const draft = drafts.get(id);
    if (draft) draft.toast = notifyProblem(error, { key: `autosave-${id}` });
    return false;
  }
}

function edited(id: string, scene: Scene, revision: number) {
  const draft = drafts.get(id);
  if (draft) draft.scene = scene;
  else drafts.set(id, { scene, revision });
  if (draft?.problem?.code === "revision_conflict") return;
  if (useSave.getState().state === "saved") useSave.setState({ state: "saving" });
  clearTimeout(timer);
  timer = setTimeout(() => void flushSave().catch(() => undefined), SAVE_DELAY_MS);
}

/** Watches the editor's scene until the returned function is called. */
export function startAutosave(given: AutosaveOptions = {}): () => void {
  options = { send: given.send ?? sendScene, onSaved: given.onSaved ?? (() => {}) };
  const { projectId } = useEditor.getState();
  showStatus(projectId);
  const current = projectId && drafts.get(projectId);
  if (current && !current.problem && !current.saving)
    timer = setTimeout(() => void flushSave().catch(() => undefined), SAVE_DELAY_MS);
  const unsubscribe = useEditor.subscribe((state, prev) => {
    if (state.projectId !== prev.projectId) {
      clearTimers();
      const left = prev.projectId && drafts.get(prev.projectId);
      if (prev.projectId && left && left.problem?.code !== "revision_conflict")
        void saveDraft(prev.projectId, left).catch(() => undefined);
      showStatus(state.projectId);
    } else if (state.projectId && state.scene && state.scene !== prev.scene) {
      edited(state.projectId, state.scene, state.revision);
    }
  });
  return () => {
    unsubscribe();
    clearTimers();
  };
}
