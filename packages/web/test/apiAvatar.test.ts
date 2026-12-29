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
