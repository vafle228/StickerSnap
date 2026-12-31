import { useEffect, useState } from "react";
import { useApp } from "../../app/store";
import { useProject } from "../../shared/api/queries";
import { useHotkey } from "../../shared/hotkeys";
import { notifyProblem } from "../../shared/notify";
import { t } from "../../shared/strings/ru";
import { useForgetting } from "../projects/actions";
import { EditorHeader } from "./EditorHeader";
import styles from "./EditorScreen.module.css";
import { Inspector } from "./inspector/Inspector";
import { useAutosave } from "./model/useAutosave";
import { useEditor } from "./model/store";
import { useRenderJobs } from "./render/useRenderJobs";
import { MissingSource } from "./stage/MissingSource";
import { VideoStage } from "./stage/VideoStage";
import { StartSlot } from "./start/StartSlot";
import { TimelineSlot } from "./timeline/TimelineSlot";

/** Artboard 3a. Stays mounted while another section is open (no router), so the playhead,
 *  the zoom and the scene being edited are where the user left them. */
export function EditorScreen({ hidden }: { hidden: boolean }) {
  const projectId = useApp((s) => s.projectId);
  const closeProject = useApp((s) => s.closeProject);
  const project = useProject(projectId);
  const loadedId = useEditor((s) => s.projectId);
  const load = useEditor((s) => s.load);
  const unload = useEditor((s) => s.unload);
  const setPlaying = useEditor((s) => s.setPlaying);
  useRenderJobs(project.data);
  useAutosave();

  useEffect(() => {
    if (project.data && project.data.id !== loadedId) load(project.data);
  }, [project.data, loadedId, load]);

  useEffect(() => {
    if (!projectId) unload();
  }, [projectId, unload]);

  // A project that cannot be opened: one popup, and the start screen takes the canvas back.
  useEffect(() => {
    if (!project.error) return;
    notifyProblem(project.error, { key: "project-open" });
    closeProject();
  }, [project.error, closeProject]);

  useEffect(() => {
    if (hidden) setPlaying(false);
  }, [hidden, setPlaying]);

  const forgetting = useForgetting((ids) => projectId !== undefined && ids.includes(projectId));
  const ready = projectId !== undefined && loadedId === projectId && !forgetting;
  // After an import the editor fades in over the start screen, a step slower than a section.
  // The class goes once the fade is done, so coming back from another section is not slowed.
  const [wasReady, setWasReady] = useState(ready);
  const [arriving, setArriving] = useState(false);
  if (ready !== wasReady) {
    setWasReady(ready);
    setArriving(ready);
  }
  useHotkey("playPause", () => setPlaying(!useEditor.getState().playing), ready && !hidden);
  useHotkey("undo", () => useEditor.getState().undo(), ready && !hidden);
  useHotkey("redo", () => useEditor.getState().redo(), ready && !hidden);

  return (
    <div className={`${styles.editor} ss-section`} hidden={hidden}>
      {/* The start screen has the window to itself (artboard 6): no name, no import, no publish */}
      {projectId && <EditorHeader ready={ready} />}
      <div className={styles.body}>
        <div
          key={ready ? "work" : "start"}
          className={arriving ? `${styles.work} ss-section ss-section-slow` : styles.work}
          onTransitionEnd={(e) => {
            if (e.target === e.currentTarget) setArriving(false);
          }}
        >
          {ready ? (
            <>
              <MissingSource />
              <VideoStage className={styles.stage} />
              <TimelineSlot active={!hidden} />
            </>
          ) : projectId ? (
            <p className={styles.loading} role="status">
              {t("editor.loading")}
            </p>
          ) : (
            <StartSlot className={styles.stage} />
          )}
        </div>
        {ready && (
          <aside className={styles.aside} aria-label={t("editor.inspector")}>
            <Inspector />
          </aside>
        )}
      </div>
    </div>
  );
}
