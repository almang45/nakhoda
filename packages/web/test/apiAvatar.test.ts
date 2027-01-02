import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/api";

afterEach(() => vi.unstubAllGlobals());

it("reads a crew picture with the token and hands it on as a data URL", async () => {
  window.sessionStorage.setItem("nakhoda.token", "secret");
  const fetched = vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob(["abc"], { type: "image/png" }) }));
  vi.stubGlobal("fetch", fetched);
  expect(await api.getCrewAvatar("crew/1")).toBe("data:image/png;base64,YWJj");
  expect(fetched).toHaveBeenCalledWith("/api/crew/crew%2F1/avatar", { headers: expect.objectContaining({ Authorization: "Bearer secret" }) });
});

it("uploads the file as the raw body, and deletes without one", async () => {
  const fetched = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
  vi.stubGlobal("fetch", fetched);
  const file = new File(["abc"], "face.png", { type: "image/png" });
  await api.setCrewAvatar("crew-1", file);
  expect(fetched).toHaveBeenCalledWith(
    "/api/crew/crew-1/avatar",
    expect.objectContaining({ method: "PUT", body: file, headers: expect.objectContaining({ "Content-Type": "application/octet-stream" }) })
  );
  await api.setCrewAvatar("crew-1", null);
  expect(fetched).toHaveBeenLastCalledWith("/api/crew/crew-1/avatar", expect.objectContaining({ method: "DELETE" }));
});

it("uploads a chat image as the raw body, reads it as a data URL and sends its id with the text", async () => {
  const fetched = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ id: "img-1" }), blob: async () => new Blob(["abc"], { type: "image/png" }) }));
  vi.stubGlobal("fetch", fetched);
  const file = new File(["abc"], "private name.png", { type: "image/png" });
  expect(await api.uploadChatImage(file)).toBe("img-1");
  expect(fetched).toHaveBeenLastCalledWith("/api/chat-images", expect.objectContaining({ method: "POST", body: file }));
  expect(await api.getChatImage("img-1")).toBe("data:image/png;base64,YWJj");
  await api.sendMessage("ws-1", "look", ["img-1"]);
  expect(fetched).toHaveBeenLastCalledWith("/api/workspaces/ws-1/send", expect.objectContaining({ body: '{"text":"look","images":["img-1"]}' }));
  await api.sendMessage("ws-1", "look");
  expect(fetched).toHaveBeenLastCalledWith("/api/workspaces/ws-1/send", expect.objectContaining({ body: '{"text":"look"}' }));
  expect(JSON.stringify(fetched.mock.calls)).not.toContain("private name");
});
