import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { clip, dataDir } from "./server";

/* The path the app exists for, on the real server with FFmpeg and the production SPA: a video
   goes in, the editor shows it with its frames and a size forecast, an edit is saved, the exact
   preview plays the server's draft, the export downloads a WEBM that passes Telegram's check,
   and the project is still there after a reload. Job progress comes over the hub, not polling. */

// DataDir isolates the registry, but the default folders for .ssproj and WEBM are in the user's home.
test.beforeEach(async ({ request }) => {
  const folders = { projects: join(dataDir, "projects"), stickers: join(dataDir, "stickers") };
  await expect(await request.patch("/api/v1/settings", { data: { folders } })).toBeOK();
});

/** Retries share the registry with the first attempt. Each import needs a distinct card. */
async function importClip(page: Page, info: TestInfo, prefix: string) {
  const name = `${prefix}-${info.repeatEachIndex}-${info.retry}`;
  await page.goto("/");
  await expect(page.getByRole("region", { name: "Режим разработки" })).toHaveCount(0);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: /^Перетащите видео или GIF сюда/ }).click();
  await (
    await chooser
  ).setFiles({
    name: `${name}.mp4`,
    mimeType: "video/mp4",
    buffer: await readFile(clip),
  });
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  return name;
}

/** Delay delivery of a real request until the user has switched screens. */
async function holdRequest(page: Page, pattern: string) {
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    pattern,
    async (route) => {
      await pending;
      await route.continue();
    },
    { times: 1 },
  );
  return { started: page.waitForRequest(pattern), release };
}

/** Drops `file` on the window, as the user drags it in from the file manager. */
async function dropFile(page: Page, name: string, bytes: Buffer) {
  const data = await page.evaluateHandle(
    ({ name, bytes }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(bytes)], name, { type: "video/webm" }));
      return transfer;
    },
    { name, bytes: [...bytes] },
  );
  await page.dispatchEvent("main", "dragenter", { dataTransfer: data });
  await page.dispatchEvent("main", "drop", { dataTransfer: data });
}

/** True once the <video> of the editor has a picture to show. */
async function playable(page: Page) {
  return page
    .locator("main video")
    .first()
    .evaluate((video: HTMLVideoElement) => {
      return video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0;
    });
}

test("imports a video, edits it, previews it exactly and exports a sticker Telegram accepts", async ({
  page,
}, testInfo) => {
  // Job polling is the fallback for a hub that is down; here every update must come over it.
  const polled: string[] = [];
  page.on("request", (request) => {
    if (/\/api\/v1\/jobs\/[^/]+$/.test(new URL(request.url()).pathname)) polled.push(request.url());
  });

  const name = await importClip(page, testInfo, "clip");
  await expect(page.getByRole("group", { name: "Отрезки" }).getByRole("button")).toContainText([
    "Стикер 1 · 3,00 с",
  ]);
  await expect(page.getByText("MP4 · 4,0 с · 30 fps · без альфы")).toBeVisible();
  // The server's playable copy of the source (MPEG-4 is not for <video>)
  await expect.poll(() => playable(page)).toBe(true);

  const inspector = page.getByRole("complementary", { name: "Инспектор" });
  await expect(inspector).toContainText(/≈ \d+ КБ/);

  // An edit: the whole picture instead of the centre square, saved to the server
  const saved = page.waitForResponse(
    (response) => response.request().method() === "PUT" && response.url().endsWith("/scene"),
  );
  await inspector.getByRole("radio", { name: "Как в источнике" }).click();
  await expect(inspector).toContainText("512 × 288");
  expect((await saved).status()).toBe(200);
  await expect(page.getByText("Сохранено")).toBeVisible();

  await page.getByRole("button", { name: "Точное превью" }).click();
  await expect(page.getByText(/^Цикл · точное · \d+ КБ$/)).toBeVisible();

  const download = page.waitForEvent("download");
  await inspector.getByRole("button", { name: "Экспорт WEBM" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("Стикер 1.webm");

  const result = inspector.getByRole("region", { name: "Стикер 1.webm готов" });
  await expect(result).toContainText("512 × 288");
  await expect(result).toContainText(/\d+ КБ из 256/);
  await expect(result.getByRole("button", { name: "Проверка Telegram пройдена" })).toBeVisible();
  expect(polled).toEqual([]);

  // The very file that downloaded passes the server's check of Telegram's rules
  await dropFile(page, "Стикер 1.webm", await readFile(await file.path()));
  const check = page.getByRole("dialog", { name: "Проверка «Стикер 1.webm»" });
  await expect(check).toContainText(/КонтейнерWEBM.*КодекVP9.*Размер кадра512 × 288/);
  await expect(check).not.toContainText("Не подходит");
  await page.keyboard.press("Escape");

  // After a reload the project is in «Проекты» with its cover, and opens with the edit and the export
  await page.reload();
  await page.getByRole("button", { name: "Проекты", exact: true }).click();
  const card = page.getByRole("button", { name: `Открыть проект «${name}»` });
  await expect(card).toBeVisible();
  const cover = page.getByRole("article").filter({ has: card }).locator("img");
  await expect
    .poll(() => cover.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(1);

  await card.click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  await expect(inspector).toContainText("512 × 288");
  await expect(inspector.getByRole("region", { name: "Стикер 1.webm готов" })).toBeVisible();
});

test("keeps both edits on disk after reopening during a save and removing the project from the list", async ({
  page,
}, testInfo) => {
  await page.clock.install();
  const name = await importClip(page, testInfo, "autosave");

  const projects = page.getByRole("button", { name: "Проекты", exact: true });
  const card = page.getByRole("button", { name: `Открыть проект «${name}»` });
  const speed = page.getByRole("slider", { name: "Скорость" });
  const loop = page.getByRole("radio", { name: "Ping-pong" });

  // Hold the first PUT until the same project reopens from the cache, then let ASP.NET save it.
  const scene = "**/api/v1/projects/*/scene";
  const saving = await holdRequest(page, scene);
  await speed.fill("1"); // log2(2×)
  await expect(speed).toHaveAttribute("aria-valuetext", "2×");
  await page.getByRole("button", { name: "Назад", exact: true }).click();
  await saving.started;
  await projects.click();
  await card.click();
  await expect(speed).toBeVisible();
  const saved = page.waitForResponse(scene);
  saving.release();
  expect((await saved).status()).toBe(200);
  await expect(page.getByText("Сохранено", { exact: true })).toBeVisible();
  await expect(speed).toHaveAttribute("aria-valuetext", "2×");

  // The second edit must be saved by «Убрать из списка» itself, even on a slow CI worker.
  await page.clock.pauseAt(new Date(Date.now() + 5000));
  await loop.click();
  await projects.click();
  const article = page.getByRole("article").filter({ has: card });
  await article.getByRole("button", { name: "Действия с проектом" }).click();
  const removing = await holdRequest(page, "**/api/v1/projects/*?mode=forget");
  await page.getByRole("menuitem", { name: /^Убрать из списка/ }).click();
  await removing.started;
  await page.clock.resume();
  // The card is still visible, but the user can't start a new edit after the last save.
  await card.click();
  await expect(page.getByText("Открываю проект…", { exact: true })).toBeVisible();
  await expect(speed).toHaveCount(0);
  const removed = page.waitForResponse("**/api/v1/projects/*?mode=forget");
  removing.release();
  expect((await removed).status()).toBe(204);
  await projects.click();
  await expect(card).toHaveCount(0);

  // «Вернуть» reopens the .ssproj by path. Reload to discard all in-memory editor state.
  await page.getByRole("button", { name: "Вернуть", exact: true }).click();
  await expect(card).toBeVisible();
  await page.reload();
  await card.click();
  await expect(speed).toHaveAttribute("aria-valuetext", "2×");
  await expect(loop).toBeChecked();
});
