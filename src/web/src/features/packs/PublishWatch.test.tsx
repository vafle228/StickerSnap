// @vitest-environment happy-dom
import { useMockServer, withProviders } from "../../test/dom";
import { useQueryClient } from "@tanstack/react-query";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { problemOf } from "../../mocks/route";
import { applyJob } from "../../shared/api/live";
import { useToasts } from "../../shared/notify";
import { PublishWatch } from "./PublishWatch";

it("replaces the wait-and-retry action when a changed source stops publication", async () => {
  const db = useMockServer("publish-errors");
  const [waiting] = db.jobs.values();
  if (!waiting) throw new Error("A waiting publication is required");
  const wrapper = withProviders();
  const { result } = renderHook(() => useQueryClient(), { wrapper });
  render(<PublishWatch />, { wrapper });
  const toast = () => useToasts.getState().toasts[0];
  await waitFor(() => expect(toast()?.action?.label).toBe("Повторить сейчас"));

  act(() =>
    applyJob(result.current, {
      ...waiting,
      state: "partial",
      error: problemOf("revision_conflict"),
    }),
  );

  await waitFor(() => expect(toast()?.action).toBeUndefined());
  expect(toast()?.description).toContain("исходное видео");
  expect(toast()?.title).toContain("2 из 4");
});
