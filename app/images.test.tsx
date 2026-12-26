// Pictures and reports in the chat.
import { describe, expect, open, test } from "nsh/test";
import { URL, STORAGE, ts, status, hub, here } from "./testing";

describe("images", () => {
  const desk = { storage: STORAGE, width: 1200, height: 800, platform: "linux" as const };
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0, 1, 0, 0, 5, 0, 1, 0x0d, 0x0a, 0x2d, 0xb4, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  function withUploads(posts: { text: string; reply_to?: string; attachments?: string[] }[], uploads: string[]) {
    return {
      ...hub(posts),
      [`POST ${URL}/api/uploads`]: () => {
        uploads.push(`/media/shot-${uploads.length + 1}.png`);
        return { body: { url: uploads[uploads.length - 1] } };
      },
    };
  }

  test("a log or a report file is a file card that opens it, not an expired image", async () => {
    const files = {
      id: "f1", ts: ts(8), from: "lead@mac", kind: "notice", text: "收口完成",
      attachments: ["/media/1794484440777-report.md", "/media/1794484440793-verify.log"],
    };
    // the app's nsh.json grants openUrl only for https, as the real hub is; a secure hub keeps the press recordable
    const secure = URL.replace("http:", "https:");
    const network = Object.fromEntries(
      Object.entries({ ...hub([], [files]), [`GET ${URL}/media/*`]: { body: "# report" } }).map(([key, value]) => [key.replace(URL, secure), value]),
    );
    const app = await open("./App.tsx", { ...desk, storage: { ...STORAGE, "hub.url": secure }, network });
    await app.waitFor("id:file-attachment");
    expect(app.count("id:file-attachment")).toBe(1);
    expect(app.shows("text:verify.log")).toBe(true);
    expect(app.shows("id:media-gone")).toBe(false);
    await app.press("id:file-attachment");
    await app.waitUntil(() => app.openedUrls().length === 1);
    expect(app.openedUrls()).toEqual([`${secure}/media/1794484440793-verify.log?token=tok`]);
    // a report opens in the reader, whose download button saves the file itself
    await app.press("id:doc-attachment");
    await app.waitFor("id:doc-download");
    await app.press("id:doc-download");
    await app.waitUntil(() => app.openedUrls().length === 2);
    expect(app.openedUrls()[1]).toBe(`${secure}/media/1794484440777-report.md?token=tok`);
  });

  test("a sound attachment plays inline, pauses, and is never an image or a file card", async () => {
    const sounds = {
      id: "s1", ts: ts(8), from: "lead@mac", kind: "notice", text: "提示音",
      attachments: ["/media/1794484440777-success.wav", "/media/1794484440793-error.wav"],
    };
    const app = await open("./App.tsx", { ...desk, network: hub([], [sounds]) });
    await app.waitFor("id:audio-attachment");
    expect(app.count("id:audio-attachment")).toBe(2);
    expect(app.count("id:file-attachment")).toBe(0);
    expect(app.shows("id:media-gone")).toBe(false);
    expect(app.shows("text:success.wav")).toBe(true);
    expect(app.audio()).toEqual([]); // nothing opened until a press
    await app.press("id:audio-play >> nth=0");
    await app.waitUntil(() => app.audio().some((c) => c.command === "resume" || c.command === "play"));
    expect(app.audio()[0].src).toBe(`${URL}/media/1794484440777-success.wav?token=tok`);
    await app.press("id:audio-play >> nth=0");
    await app.waitUntil(() => app.audio().some((c) => c.command === "pause"));
  });

  test("images page in one row and each file gets its own line below it", async () => {
    const mixed = {
      id: "f2", ts: ts(8), from: "lead@mac", kind: "notice", text: "图表",
      attachments: ["/media/1-a.png", "/media/2-b.png", "/media/3-report.md", "/media/4-verify.log"],
    };
    const app = await open("./App.tsx", { ...desk, network: hub([], [mixed]) });
    await app.waitFor("id:doc-attachment");
    expect(app.count("id:media-row")).toBe(1);
    expect(app.count("id:file-attachment")).toBe(1);
    // the row pages only the two images; the report and the log are cards outside it
    expect(app.count("id:media-row >> id:doc-attachment")).toBe(0);
    expect(app.count("id:media-row >> id:file-attachment")).toBe(0);
  });

  test("a zoomed image pages through its message's images in a loop", async () => {
    const shots = { id: "i1", ts: ts(8), from: "lead@mac", kind: "notice", text: "截图", attachments: ["/media/1-a.png", "/media/2-b.png"] };
    const app = await open("./App.tsx", { ...desk, network: { ...hub([], [shots]) } });
    await app.waitFor("label:View full size");
    await app.press("label:View full size >> nth=0");
    await app.waitFor("text:1 / 2");
    await app.press("id:image-next");
    await app.waitFor("text:2 / 2");
    await app.press("id:image-next");
    await app.waitFor("text:1 / 2");
  });

  test("an image's context menu copies it, saves it and opens the full-size viewer", async () => {
    const shot = { id: "i1", ts: ts(8), from: "lead@mac", kind: "notice", text: "截图", attachments: ["/media/1-a.png"] };
    const app = await open("./App.tsx", { ...desk, network: { ...hub([], [shot]) } });
    await app.waitFor("label:View full size");
    await app.rightClick("label:View full size");
    await app.waitFor("id:zoom-image");
    expect(app.shows("id:copy-image")).toBe(true);
    expect(app.shows("id:save-image")).toBe(true);
    await app.press("id:zoom-image");
    await app.waitFor("id:image-viewer");
  });

  test("an image that cannot be copied or saved says so", async () => {
    const shot = { id: "i1", ts: ts(8), from: "lead@mac", kind: "notice", text: "截图", attachments: ["/media/1-a.png"] };
    const app = await open("./App.tsx", { ...desk, network: { ...hub([], [shot]), [`GET ${URL}/media/1-a.png?*`]: { status: 404 } } });
    for (const [row, title] of [["id:copy-image", "Couldn’t copy the image"], ["id:save-image", "Couldn’t save the image"]]) {
      await app.waitFor("label:View full size");
      await app.rightClick("label:View full size");
      await app.waitFor(row);
      await app.press(row);
      await app.waitUntil(() => app.dialogs().some((d) => d.title === title));
    }
  });

  test("on a phone the zoomed images page by swipe, without side arrows", async () => {
    const shots = { id: "i1", ts: ts(8), from: "lead@mac", kind: "notice", text: "截图", attachments: ["/media/1-a.png", "/media/2-b.png"] };
    const app = await open("./App.tsx", { storage: STORAGE, width: 390, height: 844, platform: "ios", network: { ...hub([], [shots]) } });
    await app.waitFor("label:View full size");
    await app.press("label:View full size >> nth=0");
    await app.waitFor("text:1 / 2");
    expect(app.shows("id:image-prev")).toBe(false);
    expect(app.shows("id:image-next")).toBe(false);
    await app.drag("label:Close image >> nth=0", { x: -300, y: 0 });
    await app.waitFor("text:2 / 2");
  });

  test("desktops get zoom buttons over an image that fills the page; at full view a press still closes it", async () => {
    // (a headless run does not zoom: the zoom itself was checked in a macOS window, PR #548)
    const shot = { id: "i1", ts: ts(8), from: "lead@mac", kind: "notice", text: "截图", attachments: ["/media/1-a.png"] };
    const app = await open("./App.tsx", { ...desk, network: { ...hub([], [shot]) } });
    await app.waitFor("label:View full size");
    await app.press("label:View full size");
    await app.waitFor("id:image-zoom-in");
    expect(app.shows("id:image-zoom-out")).toBe(true);
    const page = app.layout("id:image-zoom-0")!;
    const img = app.layout("label:Close image")!;
    expect(Math.abs(img.width - page.width)).toBeLessThan(1);
    expect(Math.abs(img.height - page.height)).toBeLessThan(1);
    await app.press("label:Close image");
    await app.waitFor("id:image-viewer", { state: "gone" });
  });

  test("phones have no zoom buttons: images zoom by pinch", async () => {
    const shot = { id: "i1", ts: ts(8), from: "lead@mac", kind: "notice", text: "截图", attachments: ["/media/1-a.png"] };
    const app = await open("./App.tsx", { storage: STORAGE, width: 390, height: 844, platform: "ios", network: { ...hub([], [shot]) } });
    await app.waitFor("label:View full size");
    await app.press("label:View full size >> nth=0");
    await app.waitFor("id:image-zoom-0");
    expect(app.shows("id:image-zoom-in")).toBe(false);
  });

  test("a zoomed image fills the window, centered", async () => {
    const shot = { id: "i1", ts: ts(8), from: "lead@mac", kind: "notice", text: "截图", attachments: ["/media/1-a.png"] };
    const app = await open("./App.tsx", { ...desk, network: { ...hub([], [shot]) } });
    await app.waitFor("label:View full size");
    await app.press("label:View full size");
    await app.waitFor("id:image-viewer");
    const v = app.layout("id:image-viewer")!;
    const root = { x: 0, width: 1200 };
    console.log("viewer", JSON.stringify(v), "root", JSON.stringify(root));
    // equal margins left and right: the viewer is not pushed to one side
    expect(Math.abs(v.x - root.x - (root.x + root.width - v.x - v.width))).toBeLessThan(1);
  });

  test("Escape closes the full-size viewer, not the task page under it", async () => {
    const shot = { id: "r9", ts: ts(9), from: "dev@linux-box", kind: "notice", ref: "T-0005", thread: true, text: "截图", attachments: ["/media/1-a.png"] };
    const app = await open("./App.tsx", {
      ...desk,
      network: {
        ...hub([], [{ id: "e1", ts: ts(1), from: "dev@linux-box", kind: "notice", text: "见 T-0005" }, shot]),
        [`GET ${URL}/api/tasks/get?*`]: { body: { id: "T-0005", title: "调研", agent: "dev", state: "done", created: ts(1), request: "调研", runs: [] } },
      },
    });
    await app.press("id:task-chip-T-0005 >> nth=0");
    await app.waitFor("label:View full size");
    await app.press("label:View full size");
    await app.waitFor("id:image-viewer");
    await app.keyboard.press("Escape");
    await app.waitFor("id:image-viewer", { state: "gone" });
    expect(app.shows("id:task-composer")).toBe(true);
    // the next one leaves the page as before
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:task-composer"));
  });

  test("Escape closes the full-size viewer before what waits under it: a pending reply, a half-typed command", async () => {
    const shot = { id: "i1", ts: ts(8), from: "lead@mac", kind: "notice", text: "截图", attachments: ["/media/1-a.png"] };
    const app = await open("./App.tsx", { ...desk, network: { ...hub([], [shot]) } });
    await app.waitFor("id:opt-D-0001-B");
    await app.keyboard.press("r");
    await app.waitFor("id:reply-chip");
    for (const typed of ["", "/"]) {
      if (typed) await app.type("id:composer", typed);
      await app.press("label:View full size");
      await app.waitFor("id:image-viewer");
      await app.keyboard.press("Escape");
      await app.waitFor("id:image-viewer", { state: "gone" });
      expect(app.shows("id:reply-chip")).toBe(true);
      expect(app.value("id:composer")).toBe(typed);
    }
    await app.keyboard.press("Escape");
    await app.waitFor("id:commands", { state: "gone" });
    await app.keyboard.press("Escape");
    await app.waitFor("id:reply-chip", { state: "gone" });
  });

  test("a video is a still with a play badge that plays full size in the viewer, paged with its message's images", async () => {
    const clip = { id: "v1", ts: ts(8), from: "lead@mac", kind: "notice", text: "录屏", attachments: ["/media/1-shot.png", "/media/2-clip.mp4"] };
    const app = await open("./App.tsx", { ...desk, network: { ...hub([], [clip]) } });
    await app.waitFor("id:video-thumb");
    // nothing plays at thumbnail size: the player lives only in the zoomed viewer
    expect(app.shows("id:video-player")).toBe(false);
    await app.press("id:video-thumb");
    await app.waitFor("id:image-viewer");
    await app.waitFor("text:2 / 2");
    expect(app.shows("id:video-player")).toBe(true);
    // paging away stops the video: its player leaves with the page
    await app.press("id:image-next");
    await app.waitFor("text:1 / 2");
    await app.waitUntil(() => !app.shows("id:video-player"));
    await app.press("id:media-close");
    await app.waitUntil(() => !app.shows("id:image-viewer"));
  });

  test("a report in a message opens in a dialog that zooms, maximizes and closes; entering the chat leaves it closed", async () => {
    const report = { id: "r1", ts: ts(8), from: "lead@mac", kind: "notice", text: "推送通知梳理完成", attachments: ["/media/1762650000000-push-notifications.md"] };
    const app = await open("./App.tsx", {
      ...desk,
      network: { ...hub([], [report]), [`GET ${URL}/media/*`]: { body: "# T-9170 Push notifications\n\nAPNs and **FCM** support. D-O0011 remains readable." } },
    });
    await app.waitFor("id:doc-attachment");
    expect(app.shows("text:push-notifications")).toBe(true);
    // a report already in the conversation stays closed until the user opens it
    await app.wait(300);
    expect(app.shows("id:doc-reader")).toBe(false);
    await app.press("id:doc-attachment");
    await app.waitFor("id:doc-dialog");
    await app.waitFor("id:doc-side");
    await app.waitUntil(() => app.shows("text:T-9170 Push notifications"));
    expect(app.shows("id:task-chip-T-9170")).toBe(false);
    expect(app.shows("text:100%")).toBe(true);
    if (process.env.NOOB_SHOT) await app.screenshot(`${process.env.NOOB_SHOT}/report-dialog.png`);
    // a single report: no list or switcher in the dialog
    expect(app.shows("id:doc-list")).toBe(false);
    expect(app.shows("id:doc-older")).toBe(false);
    await app.press("id:doc-zoom-in");
    await app.waitUntil(() => app.shows("text:113%"));
    await app.press("id:doc-zoom-out");
    await app.press("id:doc-zoom-out");
    await app.waitUntil(() => app.shows("text:88%"));
    await app.press("id:doc-expand");
    await app.waitFor("label:Restore reader");
    if (process.env.NOOB_SHOT) await app.screenshot(`${process.env.NOOB_SHOT}/report-dialog-maximized.png`);
    await app.keyboard.press("Shift+Escape");
    await app.waitFor("label:Maximize reader");
    await app.press("id:doc-close");
    await app.waitUntil(() => !app.shows("id:doc-reader"));
    // the card reopens it, and Escape closes it again without leaving the page
    await app.press("id:doc-attachment");
    await app.waitFor("id:doc-reader");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:doc-reader"));
    expect(app.shows("id:composer")).toBe(true);
  });

  test("the Reports page lists every report, shows the newest and switches between them", async () => {
    const old = { id: "r0", ts: new Date(Date.now() - 8 * 86_400_000).toISOString(), from: "lead@mac", kind: "notice", text: "旧报告", attachments: ["/media/1762000000000-stale.md"] };
    const first = { id: "r1", ts: ts(6), from: "lead@mac", kind: "notice", text: "第一份", attachments: ["/media/1762650000000-alpha.md"] };
    const second = { id: "r2", ts: ts(8), from: "lead@mac", kind: "notice", text: "第二份", attachments: ["/media/1762650000001-beta.md"] };
    const app = await open("./App.tsx", {
      ...desk,
      network: { ...hub([], [old, first, second]), [`GET ${URL}/media/*`]: (req: { url: string }) => ({ body: req.url.includes("alpha") ? "# Alpha body" : req.url.includes("stale") ? "# Stale body" : "# Beta body" }) },
    });
    await app.waitFor("id:doc-attachment");
    await app.press("id:doc-reopen");
    await app.waitFor("id:reports");
    expect(app.shows("id:page-title")).toBe(true);
    // the newest opens by itself, inline: no dialog, no close button
    await app.waitUntil(() => app.shows("text:Beta body"));
    expect(app.shows("id:doc-dialog")).toBe(false);
    expect(app.shows("id:doc-close")).toBe(false);
    // every report is listed, older than 7 days too, by title
    expect(app.count("id:doc-list-item")).toBe(3);
    await app.waitFor("label:Alpha body");
    expect(app.shows("text:alpha.md")).toBe(false);
    if (process.env.NOOB_SHOT) await app.screenshot(`${process.env.NOOB_SHOT}/reports-page.png`);
    await app.press("id:doc-list-item >> nth=1");
    await app.waitUntil(() => app.shows("text:Alpha body"));
    await app.press("id:doc-older");
    await app.waitUntil(() => app.shows("text:Stale body"));
    await app.press("id:doc-newer");
    await app.waitUntil(() => app.shows("text:Alpha body"));
    // the list folds away for a wider text, and the title switches reports meanwhile
    await app.press("id:doc-list-toggle");
    await app.waitUntil(() => !app.shows("id:doc-list"));
    await app.waitFor("id:doc-switch");
    await app.press("id:doc-list-toggle");
    await app.waitFor("id:doc-list");
    // back is the chat it was opened from; the overview's button leads here too
    await app.press("label:Back to Workbench");
    await app.waitUntil(() => !app.shows("id:reports"));
    expect(app.shows("id:timeline")).toBe(true);
    await app.press("id:root-tabs >> text:Overview");
    await app.press("id:open-reports");
    await app.waitFor("id:reports");
  });

  test("the Reports page says so when there are none", async () => {
    const app = await open("./App.tsx", { ...desk, network: hub([]) });
    await app.waitFor("开始处理 T-0007，很快完成");
    // with no report, the chat has no Reports button in its header: the overview's leads here
    expect(app.shows("id:doc-reopen")).toBe(false);
    await app.press("id:root-tabs >> text:Overview");
    await app.press("id:open-reports");
    await app.waitFor("id:reports-empty");
  });

  test("a report on a task page opens in a dialog that belongs to that page", async () => {
    const report = { id: "r9", ts: ts(9), from: "dev@linux-box", kind: "notice", ref: "T-0005", thread: true, text: "调研完成", attachments: ["/media/1762650000000-task-report.md"] };
    const app = await open("./App.tsx", {
      ...desk,
      network: {
        ...hub([], [{ id: "e1", ts: ts(1), from: "dev@linux-box", kind: "notice", text: "见 T-0005" }, report]),
        [`GET ${URL}/api/tasks/get?*`]: { body: { id: "T-0005", title: "调研", agent: "dev", state: "done", created: ts(1), request: "调研", runs: [] } },
        [`GET ${URL}/media/*`]: { body: "# Task findings" },
      },
    });
    await app.press("id:task-chip-T-0005 >> nth=0");
    await app.waitFor("id:doc-attachment");
    expect(app.shows("id:doc-reader")).toBe(false);
    await app.press("id:doc-attachment");
    await app.waitFor("id:doc-dialog");
    await app.waitUntil(() => app.shows("text:Task findings"));
    // Escape closes the dialog, not the task page under it
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:doc-reader"));
    expect(app.shows("id:task-composer")).toBe(true);
    await app.press("label:Back to Workbench");
    await app.waitUntil(() => app.shows("text:开始处理 T-0007，很快完成"));
    expect(app.shows("id:doc-reader")).toBe(false);
  });

  test("a report that fails to load offers Retry, which loads it", async () => {
    let calls = 0;
    const report = { id: "r1", ts: ts(8), from: "lead@mac", kind: "notice", text: "报告", attachments: ["/media/1762650000000-flaky.md"] };
    const app = await open("./App.tsx", {
      ...desk,
      network: { ...hub([], [report]), [`GET ${URL}/media/*`]: () => (++calls === 1 ? { status: 500, body: "" } : { body: "# Second try" }) },
    });
    await app.press("id:doc-attachment");
    await app.waitFor("id:doc-retry");
    expect(app.shows("text:Couldn’t load (500)")).toBe(true);
    await app.press("id:doc-retry");
    await app.waitUntil(() => app.shows("text:Second try"));
    expect(calls).toBe(2);
  });

  test("a report that arrives while the chat is open does not open by itself", async () => {
    const later: unknown[] = [];
    const app = await open("./App.tsx", {
      ...desk,
      network: { ...hub([]), [`GET ${URL}/api/feed?*`]: () => ({ body: { events: later.splice(0) } }), [`GET ${URL}/media/*`]: { body: "# Fresh report" } },
    });
    await app.waitFor("id:composer");
    later.push({ id: "r2", ts: new Date().toISOString(), from: "lead@mac", kind: "notice", text: "新报告", attachments: ["/media/1762650000001-fresh.md"] });
    await app.waitFor("id:doc-attachment", { timeout: 10000 });
    await app.wait(300);
    expect(app.shows("id:doc-reader")).toBe(false);
  });

  for (const platform of ["ios", "android"] as const) test(`on a phone the report reader is a sheet the user opens (${platform})`, async () => {
    const later: unknown[] = [];
    const report = { id: "r1", ts: ts(8), from: "lead@mac", kind: "notice", text: "报告", attachments: ["/media/1762650000000-report.md"] };
    const app = await open("./App.tsx", {
      storage: { ...STORAGE, "hub.notifyAsked": "1" }, width: 390, height: 844, platform,
      network: { ...hub([], [report]), [`GET ${URL}/api/feed?*`]: () => ({ body: { events: later.splice(0) } }), [`GET ${URL}/media/*`]: { body: "# Report" } },
    });
    await app.waitFor("id:doc-attachment");
    // neither entering the chat nor a new report opens it on a phone
    later.push({ id: "r2", ts: new Date().toISOString(), from: "lead@mac", kind: "notice", text: "新报告", attachments: ["/media/1762650000001-new.md"] });
    await app.waitFor("新报告", { timeout: 10000 });
    await app.wait(300);
    expect(app.shows("id:doc-sheet")).toBe(false);
    expect(app.shows("id:drawer")).toBe(false);
    await app.press("id:doc-attachment >> nth=0");
    await app.waitFor("id:doc-sheet");
    expect(app.shows("id:doc-expand")).toBe(false);
    await app.press("id:doc-close");
    await app.waitUntil(() => !app.shows("id:doc-sheet"));
  });

  test("a picked image shows as a thumbnail, can be removed, and is sent with the text", async () => {
    const posts: { text: string; attachments?: string[] }[] = [];
    const uploads: string[] = [];
    const app = await open("./App.tsx", { ...desk, network: withUploads(posts, uploads) });
    await app.waitFor("id:composer");
    app.onPick(() => [{ name: "a.png", type: "image/png", data: PNG }, { name: "b.png", type: "image/png", data: PNG }]);
    await app.press("id:attach");
    await app.waitUntil(() => app.count("id:attachment") === 2);
    await app.press("label:Remove b.png");
    expect(app.count("id:attachment")).toBe(1);
    await app.type("id:composer", "看这个报错");
    await app.press("id:send");
    expect(app.count("id:attachment")).toBe(0);
    expect(app.shows("id:owner-images")).toBe(true); // the held bubble shows the image
    await app.waitUntil(() => posts.length === 1, { timeout: 8000 });
    expect(uploads.length).toBe(1);
    expect(posts[0]).toMatchObject({ text: "看这个报错", attachments: ["/media/shot-1.png"] });
  });

  test("several images in a message stay on one line in a pageable row", async () => {
    const shots = { id: "m6", ts: ts(8), from: "lead@mac", kind: "notice", text: "六张截图", attachments: ["a", "b", "c", "d", "e", "f"].map((n) => `/media/1762650000000-${n}.png`) };
    const app = await open("./App.tsx", { ...desk, network: { ...hub([], [shots]), [`GET ${URL}/media/*`]: { body: PNG, headers: { "content-type": "image/png" } } } });
    await app.waitFor("id:media-row", { timeout: 10000 });
    expect(app.count("id:media-row")).toBe(1); // one carousel, not wrapped rows
  });

  test("a composer thumbnail opens the full-size viewer, pages through the attached images, and still removes", async () => {
    const app = await open("./App.tsx", { ...desk, network: withUploads([], []) });
    await app.waitFor("id:composer");
    await app.dropFiles("id:drop-window", [`file://${here("icon.png")}`]);
    await app.waitFor("id:attachment");
    await app.dropFiles("id:drop-window", [`file://${here("icon.png")}`]);
    await app.waitUntil(() => app.count("id:attachment") === 2);
    // pressing the picture, not the close button, is what opens it
    await app.press("label:View icon.png >> nth=0");
    await app.waitFor("text:1 / 2");
    await app.press("id:image-next");
    await app.waitFor("text:2 / 2");
    await app.press("label:Close image >> nth=0");
    await app.waitUntil(() => !app.shows("text:1 / 2"));
    expect(app.count("id:attachment")).toBe(2);
    // reopening on the second picture starts there, not back at the first
    await app.press("label:View icon.png >> nth=1");
    await app.waitFor("text:2 / 2");
    await app.press("label:Close image >> nth=0");
    await app.waitUntil(() => !app.shows("text:2 / 2"));
    // the close button still removes the attachment
    await app.press("label:Remove icon.png >> nth=1");
    expect(app.count("id:attachment")).toBe(1);
    expect(app.shows("id:image-viewer")).toBe(false); // removing is not a press on the picture
  });

  test("undo brings the image back to the composer; nothing is uploaded", async () => {
    const posts: { text: string }[] = [];
    const uploads: string[] = [];
    const app = await open("./App.tsx", { ...desk, network: withUploads(posts, uploads) });
    await app.waitFor("id:composer");
    app.onPick(() => [{ name: "a.png", type: "image/png", data: PNG }]);
    await app.press("id:attach");
    await app.waitFor("id:attachment");
    await app.press("id:send"); // an image alone can be sent
    await app.keyboard.press("mod+z");
    expect(app.count("id:attachment")).toBe(1);
    await app.wait(900);
    expect(uploads.length).toBe(0);
    expect(posts.length).toBe(0);
  });

  test("a pasted screenshot attaches; a non-image is refused", async () => {
    const posts: { text: string; attachments?: string[] }[] = [];
    const uploads: string[] = [];
    const app = await open("./App.tsx", { ...desk, network: withUploads(posts, uploads) });
    await app.waitFor("id:composer");
    await app.paste("id:composer", { files: [here("icon.png")] });
    await app.waitFor("id:attachment");
    await app.paste("id:composer", { files: [here("hub.ts")] });
    await app.waitFor("id:attach-note");
    expect(app.shows("Only images can be sent")).toBe(true);
    expect(app.count("id:attachment")).toBe(1);
    await app.submit("id:composer");
    await app.waitUntil(() => posts.length === 1, { timeout: 8000 });
    expect(posts[0]).toMatchObject({ text: "", attachments: ["/media/shot-1.png"] });
  });

  test("a long paste goes as a Markdown file; a short one goes into the box", async () => {
    const posts: { text: string; attachments?: string[] }[] = [];
    const uploads: string[] = [];
    const app = await open("./App.tsx", { ...desk, network: withUploads(posts, uploads) });
    await app.waitFor("id:composer");
    await app.paste("id:composer", { text: "看这个" });
    expect(app.value("id:composer")).toBe("看这个");
    await app.paste("id:composer", { text: Array(200).fill("log line").join("\n") });
    await app.waitFor("id:pasted-doc");
    expect(app.value("id:composer")).toBe("看这个");
    await app.submit("id:composer");
    await app.waitUntil(() => posts.length === 1, { timeout: 8000 });
    expect(posts[0]).toMatchObject({ text: "看这个", attachments: ["/media/shot-1.png"] });
  });

  test("a pasted Markdown or text file goes as a Markdown document", async () => {
    const posts: { text: string; attachments?: string[] }[] = [];
    const uploads: string[] = [];
    const app = await open("./App.tsx", { ...desk, network: withUploads(posts, uploads) });
    await app.waitFor("id:composer");
    await app.paste("id:composer", { files: [here("fixtures/notes.txt")] });
    await app.waitFor("id:pasted-doc");
    expect(app.shows("label:notes.md")).toBe(true);
    await app.type("id:composer", "读一下");
    await app.submit("id:composer");
    await app.waitUntil(() => posts.length === 1, { timeout: 8000 });
    expect(posts[0].attachments?.length).toBe(1);
  });

  for (const platform of ["ios", "linux"] as const) test(`images sent without words do not move when the hub has them and the recall button goes away (${platform})`, async () => {
    const posts: { text: string; attachments?: string[] }[] = [];
    const above = { id: "above", ts: ts(1), from: "agent", kind: "notice", text: "上面的一句" };
    const network = { ...withUploads(posts, []), [`GET ${URL}/api/feed`]: { body: { events: [above] } }, [`POST ${URL}/api/messages`]: (r: { body?: string | null }) => {
      const m = JSON.parse(r.body!);
      posts.push(m);
      return { body: { id: "sent-1", ts: new Date().toISOString(), from: "owner", kind: "owner", text: m.text, client_id: m.client_id, attachments: m.attachments } };
    } };
    const app = await open("./App.tsx", { ...desk, platform, network });
    await app.waitFor("text:上面的一句");
    await app.paste("id:composer", { files: [here("icon.png")] });
    await app.waitFor("id:attachment");
    if (platform === "ios") await app.press("label:Send");
    else await app.submit("id:composer");
    await app.waitFor("id:recall-send");
    const gap = () => app.layout("id:owner-images")!.y - app.layout("text:上面的一句")!.y;
    await app.wait(400); // the bubble has settled
    const held = gap();
    await app.waitUntil(() => posts.length === 1, { timeout: 8000 });
    await app.waitUntil(() => !app.shows("id:recall-send"));
    expect(gap()).toBe(held);
  });

  test("in a project a pasted image sends there without leaving the reading place", async () => {
    const chans = [{ slug: "docs", name: "Docs", goal: "文档多语言", status: "active", created: ts(-900), last_activity: ts(60), stale: false, count: 0, refs: [], items: [] }];
    const talk = Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, ts: ts(i), from: "noob@primary", kind: "notice", text: `Project line ${i}\n${"Some longer content. ".repeat(6)}`, channel: "docs" }));
    const posts: { text: string; attachments?: string[]; channel?: string }[] = [];
    const uploads: string[] = [];
    const app = await open("./App.tsx", { ...desk, network: { ...withUploads(posts, uploads), [`GET ${URL}/api/channels`]: { body: { channels: chans } }, [`GET ${URL}/api/channels/feed?*`]: { body: { events: talk } } } });
    await app.waitFor("id:side-project-docs");
    await app.press("id:side-project-docs");
    await app.waitFor("text:/Project line 59/");
    await app.scroll("id:timeline", -3000);
    await app.waitUntil(() => !app.shows("text:/Project line 59/"));
    await app.paste("id:composer", { files: [here("icon.png")] });
    await app.waitFor("id:attachment");
    await app.type("id:composer", "see this");
    await app.submit("id:composer");
    // the hold for Undo is not shown; the status appears once the hub has the message
    await app.waitFor("id:send-status >> text:Sent", { timeout: 8000 });
    expect(app.shows("text:/Project line 59/")).toBe(false);
    await app.waitUntil(() => posts.length === 1, { timeout: 8000 });
    expect(posts[0]).toMatchObject({ text: "see this", channel: "docs", attachments: ["/media/shot-1.png"] });
  });

  test("an image file dropped anywhere on the window attaches", async () => {
    const app = await open("./App.tsx", { ...desk, network: withUploads([], []) });
    await app.waitFor("id:composer");
    await app.dropFiles("id:drop-window", [`file://${here("icon.png")}`]);
    await app.waitFor("id:attachment");
    expect(app.count("id:attachment")).toBe(1);
  });
});
