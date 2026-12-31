// @vitest-environment happy-dom
import { server, useMockServer, withProviders } from "../../../test/dom";
import { useQueryClient } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { MockDb } from "../../../mocks/data";
import { problem, problemOf, route } from "../../../mocks/route";
import { applyJob } from "../../../shared/api/live";
import { keys } from "../../../shared/api/queries";
import type { Job } from "../../../shared/api/types";
import { useToasts } from "../../../shared/notify";
import { useEditor } from "../model/store";
import { useRender } from "./store";
import { useRenderJobs } from "./useRenderJobs";

afterEach(() => useRender.getState().reset());

const toast = () => useToasts.getState().toasts.find((t) => !t.leaving);

async function failedExport(db: MockDb) {
  const [project, other] = db.projects;
  if (!project || !other) throw new Error("Two projects required");
  const job: Job = {
    id: "original",
    kind: "export",
    projectId: project.id,
    createdAt: project.savedAt,
    state: "running",
    progress: { fraction: 0, stage: "probe" },
    items: [{ segmentId: "seg-1", state: "exporting", fraction: 0 }],
  };
  const posts: string[] = [];
  server.events.on("request:start", ({ request }) => {
    if (request.method === "POST") posts.push(new URL(request.url).pathname);
  });
  db.jobs.set(job.id, job);
  useEditor.getState().load(project);
  const { result } = renderHook(
    () => {
      useRenderJobs(project);
      return useQueryClient();
    },
    { wrapper: withProviders() },
  );
  await waitFor(() => expect(toast()?.progress).toBe(0));
  const client = result.current;
  act(() => applyJob(client, { ...job, state: "failed", error: problemOf("disk_full") }));
  await waitFor(() => expect(useRender.getState().exporting).toBeUndefined());
  return { job, client, posts, project, other };
}

it("retries the same export and processes the second terminal update with the same job ID", async () => {
  const { job, client, posts, project } = await failedExport(useMockServer("ok"));
  server.use(route("post", "/api/v1/jobs/{jobId}/retry", () => ({ status: 202, body: job })));
  expect(toast()?.title).toContain(project.name);
  act(() => toast()?.action?.onClick());
  await waitFor(() => expect(useRender.getState().exporting?.jobId).toBe(job.id));
  expect(posts).toEqual(["/api/v1/jobs/original/retry"]);
  act(() => applyJob(client, { ...job, state: "failed", error: problemOf("revision_conflict") }));
  await waitFor(() => expect(useRender.getState().exporting).toBeUndefined());
  expect(toast()?.description).toContain("исходное видео");
  expect(toast()?.action).toBeUndefined();
});

it("keeps the conflict that arrived over SignalR before the retry response", async () => {
  const { job, client } = await failedExport(useMockServer("ok"));
  server.use(
    route("post", "/api/v1/jobs/{jobId}/retry", () => {
      applyJob(client, { ...job, state: "failed", error: problemOf("revision_conflict") });
      return { status: 202, body: job };
    }),
  );
  act(() => toast()?.action?.onClick());
  await waitFor(() => expect(toast()?.action).toBeUndefined());
  expect(client.getQueryData<Job>(keys.job(job.id))?.state).toBe("failed");
  expect(useRender.getState().exporting).toBeUndefined();
});

it("stops at a rejected retry without starting another export", async () => {
  const { posts } = await failedExport(useMockServer("ok"));
  server.use(route("post", "/api/v1/jobs/{jobId}/retry", () => problem("revision_conflict")));
  act(() => toast()?.action?.onClick());
  const warning = () => useToasts.getState().toasts.at(-1);
  await waitFor(() => expect(warning()?.title).toContain("исходное видео"));
  expect(warning()?.action).toBeUndefined();
  expect(posts).toEqual(["/api/v1/jobs/original/retry"]);
  expect(useRender.getState().exporting).toBeUndefined();
});

it.each(["switch", "remove"])(
  "does not retry in another project or for a deleted segment (%s)",
  async (change) => {
    const { posts, other } = await failedExport(useMockServer("ok"));
    const retry = toast()?.action;
    act(() => {
      if (change === "switch") useEditor.getState().load(other);
      else
        useEditor.getState().edit((scene) => {
          scene.segments.shift();
        });
    });
    act(() => retry?.onClick());
    await waitFor(() => expect(useToasts.getState().toasts.at(-1)?.tone).toBe("warning"));
    expect(posts).toEqual([]);
  },
);
