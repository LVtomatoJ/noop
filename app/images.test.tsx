// Pictures, sound, films and files: in a message, in the viewer, and on their way out of the message box.
import { describe, expect, open, test } from "nsh/test";
import { URL, STORAGE, ts, go, hub, here } from "./testing";

/** The chat, opened from Today. */
async function chat(options: NonNullable<Parameters<typeof open>[1]>) {
  const app = await open("./App.tsx", { storage: STORAGE, ...options });
  await go(app, "chat");
  return app;
}

describe("images", () => {
  const desk = { width: 1200, height: 800, platform: "linux" as const };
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

  test("a sound attachment plays inline, pauses, and is never an image or a file card", async () => {
    const sounds = {
      id: "s1", ts: ts(8), from: "lead@mac", kind: "notice", text: "提示音",
      attachments: ["/media/1794484440777-success.wav", "/media/1794484440793-error.wav"],
    };
    const app = await chat({ ...desk, network: hub([], [sounds]) });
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
    const app = await chat({ ...desk, network: hub([], [mixed]) });
    await app.waitFor("id:doc-attachment");
    expect(app.count("id:media-row")).toBe(1);
    expect(app.count("id:file-attachment")).toBe(1);
    // the row pages only the two images; the report and the log are cards outside it
    expect(app.count("id:media-row >> id:doc-attachment")).toBe(0);
    expect(app.count("id:media-row >> id:file-attachment")).toBe(0);
  });

  test("a zoomed image pages through its message's images in a loop", async () => {
    const shots = { id: "i1", ts: ts(8), from: "lead@mac", kind: "notice", text: "截图", attachments: ["/media/1-a.png", "/media/2-b.png"] };
    const app = await chat({ ...desk, network: { ...hub([], [shots]) } });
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
    const app = await chat({ ...desk, network: { ...hub([], [shot]) } });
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
    const app = await chat({ ...desk, network: { ...hub([], [shot]), [`GET ${URL}/media/1-a.png?*`]: { status: 404 } } });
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
    const app = await chat({ width: 390, height: 844, platform: "ios", network: { ...hub([], [shots]) } });
    await app.waitFor("label:View full size");
    await app.press("label:View full size >> nth=0");
    await app.waitFor("text:1 / 2");
    expect(app.shows("id:image-prev")).toBe(false);
    expect(app.shows("id:image-next")).toBe(false);
    await app.drag("label:Close image >> nth=0", { x: -300, y: 0 });
    await app.waitFor("text:2 / 2");
  });

  test("desktops get zoom buttons over an image that fills the page; at full view a press still closes it", async () => {
    // (a headless run does not zoom: the zoom itself was checked in a macOS window)
    const shot = { id: "i1", ts: ts(8), from: "lead@mac", kind: "notice", text: "截图", attachments: ["/media/1-a.png"] };
    const app = await chat({ ...desk, network: { ...hub([], [shot]) } });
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
    const app = await chat({ width: 390, height: 844, platform: "ios", network: { ...hub([], [shot]) } });
    await app.waitFor("label:View full size");
    await app.press("label:View full size >> nth=0");
    await app.waitFor("id:image-zoom-0");
    expect(app.shows("id:image-zoom-in")).toBe(false);
  });

  test("a zoomed image fills the window, centered", async () => {
    const shot = { id: "i1", ts: ts(8), from: "lead@mac", kind: "notice", text: "截图", attachments: ["/media/1-a.png"] };
    const app = await chat({ ...desk, network: { ...hub([], [shot]) } });
    await app.waitFor("label:View full size");
    await app.press("label:View full size");
    await app.waitFor("id:image-viewer");
    const v = app.layout("id:image-viewer")!;
    const root = { x: 0, width: 1200 };
    // equal margins left and right: the viewer is not pushed to one side
    expect(Math.abs(v.x - root.x - (root.x + root.width - v.x - v.width))).toBeLessThan(1);
  });

  test("a video is a still with a play badge that plays full size in the viewer, paged with its message's images", async () => {
    const clip = { id: "v1", ts: ts(8), from: "lead@mac", kind: "notice", text: "录屏", attachments: ["/media/1-shot.png", "/media/2-clip.mp4"] };
    const app = await chat({ ...desk, network: { ...hub([], [clip]) } });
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

  for (const platform of ["ios", "android"] as const) test(`on a phone the report reader is a sheet the user opens (${platform})`, async () => {
    const later: unknown[] = [];
    const report = { id: "r1", ts: ts(8), from: "lead@mac", kind: "notice", text: "报告", attachments: ["/media/1762650000000-report.md"] };
    const app = await chat({
      width: 390, height: 844, platform,
      network: { ...hub([], [report]), [`GET ${URL}/api/feed?*`]: () => ({ body: { events: later.splice(0) } }), [`GET ${URL}/media/*`]: { body: "# Report" } },
    });
    await app.waitFor("id:doc-attachment");
    // neither entering the chat nor a new report opens it on a phone
    later.push({ id: "r2", ts: new Date().toISOString(), from: "lead@mac", kind: "notice", text: "新报告", attachments: ["/media/1762650000001-new.md"] });
    await app.waitFor("新报告", { timeout: 10000 });
    await app.wait(300);
    expect(app.shows("id:doc-sheet")).toBe(false);
    await app.press("id:doc-attachment >> nth=0");
    await app.waitFor("id:doc-sheet");
    expect(app.shows("id:doc-expand")).toBe(false);
    await app.press("id:doc-close");
    await app.waitUntil(() => !app.shows("id:doc-sheet"));
  });

  test("a picked image shows as a thumbnail, can be removed, and is sent with the text", async () => {
    const posts: { text: string; attachments?: string[] }[] = [];
    const uploads: string[] = [];
    const app = await chat({ ...desk, network: withUploads(posts, uploads) });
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
    const app = await chat({ ...desk, network: { ...hub([], [shots]), [`GET ${URL}/media/*`]: { body: PNG, headers: { "content-type": "image/png" } } } });
    await app.waitFor("id:media-row", { timeout: 10000 });
    expect(app.count("id:media-row")).toBe(1); // one carousel, not wrapped rows
  });

  test("dropping a text file attaches it as a document", async () => {
    const app = await chat({ ...desk, network: withUploads([], []) });
    await app.dropFiles("id:drop-window", [`file://${here("fixtures/notes.txt")}`]);
    await app.waitFor("label:notes.md");
  });

  test("a composer thumbnail opens the full-size viewer, pages through the attached images, and still removes", async () => {
    const app = await chat({ ...desk, network: withUploads([], []) });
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
    const app = await chat({ ...desk, network: withUploads(posts, uploads) });
    app.onPick(() => [{ name: "a.png", type: "image/png", data: PNG }]);
    await app.press("id:attach");
    await app.waitFor("id:attachment");
    await app.press("id:send"); // an image alone can be sent
    await app.keyboard.press("mod+z");
    expect(app.count("id:attachment")).toBe(1);
    await app.wait(6000);
    expect(uploads.length).toBe(0);
    expect(posts.length).toBe(0);
  });

  test("a pasted screenshot attaches; a non-image is refused", async () => {
    const posts: { text: string; attachments?: string[] }[] = [];
    const uploads: string[] = [];
    const app = await chat({ ...desk, network: withUploads(posts, uploads) });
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
    const app = await chat({ ...desk, network: withUploads(posts, uploads) });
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
    const app = await chat({ ...desk, network: withUploads(posts, uploads) });
    await app.paste("id:composer", { files: [here("fixtures/notes.txt")] });
    await app.waitFor("id:pasted-doc");
    expect(app.shows("label:notes.md")).toBe(true);
    await app.type("id:composer", "读一下");
    await app.submit("id:composer");
    await app.waitFor("label:Open notes.md");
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
    const app = await chat({ ...desk, platform, network });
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
});
