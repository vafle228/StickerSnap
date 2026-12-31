import type { Problem, Scene } from "../../../shared/api/types";
import type { ToastHandle } from "../../../shared/notify";

/** A dirty scene outlives its editor until the server acknowledges that exact scene.
 *  Keep the base revision with it, even if a different snapshot arrives in the query cache. */
export interface Draft {
  scene: Scene;
  revision: number;
  problem?: Problem;
  toast?: ToastHandle;
  saving?: Promise<number>;
}

export const drafts = new Map<string, Draft>();

export function discardDraft(id: string) {
  drafts.get(id)?.toast?.close();
  drafts.delete(id);
}
