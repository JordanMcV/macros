import { describe, expect, it, vi } from "vitest";
import { untilDelivered } from "./grants.ts";

function watched() {
  const aborter = new AbortController();
  const abandon = vi.fn(async () => {});
  const response = untilDelivered(new Response('{"access_token":"t"}'), aborter.signal, abandon);
  return { aborter, abandon, response };
}

describe("untilDelivered", () => {
  it("never abandons once the body was read to the end, even if the request aborts later", async () => {
    const { aborter, abandon, response } = watched();
    expect(await response.json()).toEqual({ access_token: "t" });
    aborter.abort();
    expect(abandon).not.toHaveBeenCalled();
  });

  it("abandons once when the body is cancelled and the request then aborts", async () => {
    const { aborter, abandon, response } = watched();
    await response.body?.cancel();
    aborter.abort();
    expect(abandon).toHaveBeenCalledTimes(1);
  });

  it("abandons once when the request aborts and the body is then cancelled", async () => {
    const { aborter, abandon, response } = watched();
    aborter.abort();
    await response.body?.cancel();
    expect(abandon).toHaveBeenCalledTimes(1);
  });

  it("abandons when reading the body fails", async () => {
    const aborter = new AbortController();
    const abandon = vi.fn(async () => {});
    const failing = new ReadableStream({
      pull(controller) {
        controller.error(new Error("socket gone"));
      },
    });
    const response = untilDelivered(new Response(failing), aborter.signal, abandon);
    await expect(response.text()).rejects.toThrow("socket gone");
    aborter.abort();
    expect(abandon).toHaveBeenCalledTimes(1);
  });
});
