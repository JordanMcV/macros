import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Detector, startScan } from "./scanner.ts";

type Frame = Array<{ format: string; rawValue: string }>;

function fakeCamera() {
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  return { track, stream };
}

function fakeVideo() {
  const video = document.createElement("video");
  Object.defineProperty(video, "readyState", { value: HTMLMediaElement.HAVE_ENOUGH_DATA });
  video.play = vi.fn(() => Promise.resolve());
  return video;
}

// Returns the frames in order, then empty frames.
function detectorFor(frames: Frame[]): Detector {
  return { detect: vi.fn(async () => frames.shift() ?? []) };
}

function setUp(getUserMedia: () => Promise<MediaStream>) {
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
}

describe("startScan", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
  });

  it("reports a code seen in two frames in a row as OFF stores it, and turns the camera off", async () => {
    const { track, stream } = fakeCamera();
    setUp(() => Promise.resolve(stream));
    const onCode = vi.fn();
    const onFailure = vi.fn();
    const ean = { format: "upc_a", rawValue: "036000291452" };
    startScan({
      video: fakeVideo(),
      onCode,
      onFailure,
      loadDetector: async () => detectorFor([[ean], [ean]]),
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(onCode).toHaveBeenCalledExactlyOnceWith("0036000291452");
    expect(onFailure).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalled();
  });

  it("ignores a code with a wrong check digit", async () => {
    const { stream } = fakeCamera();
    setUp(() => Promise.resolve(stream));
    const onCode = vi.fn();
    const bad = { format: "ean_13", rawValue: "8720182592447" };
    const session = startScan({
      video: fakeVideo(),
      onCode,
      onFailure: vi.fn(),
      loadDetector: async () => detectorFor([[bad], [bad], [bad]]),
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(onCode).not.toHaveBeenCalled();
    session.stop();
  });

  it.each([
    ["NotAllowedError", "denied"],
    ["NotFoundError", "no_camera"],
    ["NotReadableError", "camera_failed"],
  ])("reports %s from the camera as %s", async (name, failure) => {
    setUp(() => Promise.reject(new DOMException("no", name)));
    const onFailure = vi.fn();
    startScan({ video: fakeVideo(), onCode: vi.fn(), onFailure, loadDetector: async () => detectorFor([]) });

    await vi.advanceTimersByTimeAsync(0);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it("reports unsupported without mediaDevices", async () => {
    const onFailure = vi.fn();
    startScan({ video: fakeVideo(), onCode: vi.fn(), onFailure, loadDetector: async () => detectorFor([]) });

    await vi.advanceTimersByTimeAsync(0);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("unsupported");
  });

  it("turns the camera off when the decoder fails to load", async () => {
    const { track, stream } = fakeCamera();
    setUp(() => Promise.resolve(stream));
    const onFailure = vi.fn();
    startScan({
      video: fakeVideo(),
      onCode: vi.fn(),
      onFailure,
      loadDetector: () => Promise.reject(new TypeError("wasm fetch failed")),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("decoder_failed");
    expect(track.stop).toHaveBeenCalled();
  });

  it("turns a camera off that opens after stop(), and reports nothing", async () => {
    const { track, stream } = fakeCamera();
    let open: (value: MediaStream) => void = () => undefined;
    setUp(() => new Promise((resolve) => (open = resolve)));
    const onCode = vi.fn();
    const onFailure = vi.fn();
    const session = startScan({
      video: fakeVideo(),
      onCode,
      onFailure,
      loadDetector: async () => detectorFor([]),
    });

    session.stop();
    open(stream);
    await vi.advanceTimersByTimeAsync(1000);
    expect(track.stop).toHaveBeenCalled();
    expect(onCode).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });
});
