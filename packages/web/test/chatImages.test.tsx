import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CHAT_IMAGE_SIDE, type ChatMessage, type Workspace } from "@nakhoda/shared";

vi.mock("../src/api", () => ({
  api: {
    sendMessage: vi.fn(async () => undefined),
    uploadChatImage: vi.fn(async (image: File) => `id-of-${image.name}`),
    getChatImage: vi.fn(async () => "data:image/png;base64,c2VudA=="),
    getChanges: vi.fn(async () => ({ isRepo: false, files: [] })),
  },
  dataUrl: vi.fn(async () => "data:image/png;base64,YWJj"),
}));
globalThis.ResizeObserver = class {
  observe = vi.fn();
  disconnect = vi.fn();
} as unknown as typeof ResizeObserver;

const { api } = await import("../src/api");
const { ChatPane } = await import("../src/components/ChatPane");
const { attachImage } = await import("../src/chatImages");
const { forgetKept } = await import("../src/kept");

const close = vi.fn();
const decode = vi.fn(async () => ({ width: 800, height: 600, close }));

beforeEach(() => vi.stubGlobal("createImageBitmap", decode));
afterEach(() => {
  cleanup();
  forgetKept();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const chat = (messages: ChatMessage[] = []): Workspace =>
  ({
    id: "ws-1",
    name: "lead",
    engine: "claude",
    backend: "chat",
    status: "done",
    cwd: "/repo",
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    messages,
  }) as unknown as Workspace;

const png = (name = "shot.png", type = "image/png") => new File(["abc"], name, { type });
const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message lead" });
const sendButton = () => screen.getByRole<HTMLButtonElement>("button", { name: /^Send/ });
const thumbnails = () => screen.queryAllByRole("img").map((img) => img.getAttribute("alt"));
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

/** Returns whether the browser's own paste was prevented. */
async function paste(files: File[], text: Record<string, string> = {}): Promise<boolean> {
  const event = createEvent.paste(box(), { clipboardData: { files, getData: (type: string) => text[type] ?? "" } });
  fireEvent(box(), event);
  await settle();
  return event.defaultPrevented;
}
async function pick(files: File[]) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(input, { target: { files } });
  await settle();
}

describe("images in the message box", () => {
  it("adds a thumbnail for a pasted and for a picked image, and sends both with the text", async () => {
    render(<ChatPane workspace={chat()} />);
    expect(await paste([png("a.png")])).toBe(true);
    await pick([png("b.png")]);
    expect(thumbnails()).toEqual(["Image 1: a.png", "Image 2: b.png"]);
    expect(screen.getByText("Images to send: 2").getAttribute("aria-live")).toBe("polite");
    expect(api.uploadChatImage).not.toHaveBeenCalled();
    fireEvent.change(box(), { target: { value: "compare" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    await settle();
    expect(api.sendMessage).toHaveBeenCalledWith("ws-1", "compare", ["id-of-a.png", "id-of-b.png"]);
    expect(thumbnails()).toEqual([]);
    expect(box().value).toBe("");
  });

  it("sends an image without text", async () => {
    render(<ChatPane workspace={chat()} />);
    expect(sendButton().disabled).toBe(true);
    await paste([png()]);
    fireEvent.click(sendButton());
    await settle();
    expect(api.sendMessage).toHaveBeenCalledWith("ws-1", "", ["id-of-shot.png"]);
  });

  it("removes an image with a button the keyboard reaches, and puts the focus back in the box", async () => {
    render(<ChatPane workspace={chat()} />);
    await paste([png("a.png"), png("b.png")]);
    const remove = screen.getByRole<HTMLButtonElement>("button", { name: "Remove image 1: a.png" });
    expect(remove.tabIndex).toBe(0);
    remove.focus();
    fireEvent.click(remove);
    expect(thumbnails()).toEqual(["Image 1: b.png"]);
    expect(document.activeElement).toBe(box());
  });

  it("leaves a text paste to the browser, also when a program adds a picture of the text", async () => {
    render(<ChatPane workspace={chat()} />);
    expect(await paste([], { "text/plain": "hello" })).toBe(false);
    expect(await paste([png()], { "text/plain": "cells", "text/html": "<table></table>" })).toBe(false);
    expect(thumbnails()).toEqual([]);
  });

  it("keeps the text and the images when the daemon refuses one", async () => {
    vi.mocked(api.uploadChatImage).mockRejectedValueOnce(new Error("Not a PNG, JPEG, WebP or GIF image"));
    render(<ChatPane workspace={chat()} />);
    await paste([png()]);
    fireEvent.change(box(), { target: { value: "look" } });
    fireEvent.click(sendButton());
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Not a PNG, JPEG, WebP or GIF image");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(box().value).toBe("look");
    expect(thumbnails()).toEqual(["Image 1: shot.png"]);
  });

  it("refuses another type, a broken image and a fifth one, and keeps the draft", async () => {
    render(<ChatPane workspace={chat()} />);
    fireEvent.change(box(), { target: { value: "look" } });
    await pick([png("logo.svg", "image/svg+xml")]);
    expect(screen.getByRole("alert").textContent).toContain("logo.svg is not a PNG, JPEG, WebP or GIF image");
    decode.mockRejectedValueOnce(new Error("decode"));
    await pick([png("broken.png")]);
    expect(screen.getByRole("alert").textContent).toContain("broken.png could not be read as an image");
    expect(thumbnails()).toEqual([]);
    await pick(["1", "2", "3", "4", "5"].map((n) => png(n)));
    expect(screen.getByRole("alert").textContent).toContain("at most 4 images");
    expect(thumbnails()).toHaveLength(4);
    expect(box().value).toBe("look");
  });

  it("is off where the engine takes no images, and says why", async () => {
    render(<ChatPane workspace={chat()} noImages="Antigravity chats take no images" />);
    const button = screen.getByRole("button", { name: "Add images. Antigravity chats take no images" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const opened = vi.spyOn(HTMLInputElement.prototype, "click");
    fireEvent.click(button);
    expect(opened).not.toHaveBeenCalled();
    await paste([png()]);
    expect(screen.getByRole("alert").textContent).toContain("Antigravity chats take no images");
    expect(thumbnails()).toEqual([]);
  });
});

it("makes an image over the limit smaller", async () => {
  decode.mockResolvedValueOnce({ width: MAX_CHAT_IMAGE_SIDE * 2, height: 1000, close });
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as null);
  const small = new Blob(["small"], { type: "image/png" });
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(small));
  expect((await attachImage(png())).image).toBe(small);
  expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, MAX_CHAT_IMAGE_SIDE, 500);
  expect(close).toHaveBeenCalled();
});

describe("images of sent messages", () => {
  const sent = { role: "user", content: "look", timestamp: 1, images: ["img-1", "img-2"] } as unknown as ChatMessage;

  it("show in the chat, read by their id", async () => {
    render(<ChatPane workspace={chat([sent])} />);
    await settle();
    expect(api.getChatImage).toHaveBeenCalledWith("img-1");
    expect(screen.getByRole("img", { name: "Image 2 of 2 sent with this message" }).getAttribute("src")).toBe("data:image/png;base64,c2VudA==");
  });

  it("say so when one cannot be loaded", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(api.getChatImage).mockRejectedValueOnce(new Error("404"));
    render(<ChatPane workspace={chat([sent])} />);
    await settle();
    expect(screen.getByRole("img", { name: "Image 1 of 2 sent with this message, could not be loaded" })).toBeTruthy();
  });
});
