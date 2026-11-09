import { createScanConfirmer, normaliseScannedBarcode, SCAN_FORMATS } from "@macros/shared";

export type ScanFailure = "unsupported" | "denied" | "no_camera" | "camera_failed" | "decoder_failed";

type Detection = { format: string; rawValue: string };
export type Detector = { detect(source: HTMLVideoElement): Promise<Detection[]> };

type NativeDetectorClass = {
  new (options: { formats: string[] }): Detector;
  getSupportedFormats(): Promise<string[]>;
};

const FRAME_INTERVAL_MS = 150;

// The native BarcodeDetector where it reads every retail format (Chrome on Android). Elsewhere,
// including iOS Safari, the ZXing WebAssembly ponyfill. Its .wasm comes from our own origin, never
// the CDN the library uses by default, and only loads when the scanner opens.
export async function loadDetector(): Promise<Detector> {
  const Native = (globalThis as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector;
  if (Native) {
    const supported = await Native.getSupportedFormats().catch((): string[] => []);
    if (SCAN_FORMATS.every((format) => supported.includes(format))) {
      return new Native({ formats: [...SCAN_FORMATS] });
    }
  }
  const [{ BarcodeDetector, prepareZXingModule }, { default: wasmUrl }] = await Promise.all([
    import("barcode-detector/ponyfill"),
    import("zxing-wasm/reader/zxing_reader.wasm?url"),
  ]);
  prepareZXingModule({
    overrides: {
      locateFile: (path: string, prefix: string) => (path.endsWith(".wasm") ? wasmUrl : prefix + path),
    },
  });
  return new BarcodeDetector({ formats: [...SCAN_FORMATS] });
}

function cameraFailure(error: unknown): ScanFailure {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "no_camera";
  return "camera_failed";
}

export type ScanSession = { stop(): void };

// Streams the rear camera into `video` and reads frames until a code is confirmed. No frame is
// stored or sent anywhere. The stream stops on a code, on a failure, and on stop().
export function startScan(options: {
  video: HTMLVideoElement;
  onCode: (barcode: string) => void;
  onFailure: (failure: ScanFailure) => void;
  loadDetector?: () => Promise<Detector>;
}): ScanSession {
  let stopped = false;
  let stream: MediaStream | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const confirm = createScanConfirmer();

  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = null;
    options.video.srcObject = null;
  };
  const fail = (failure: ScanFailure) => {
    if (stopped) return;
    stop();
    options.onFailure(failure);
  };

  void (async () => {
    if (!navigator.mediaDevices?.getUserMedia) return fail("unsupported");
    // Both start at once; the decoder download overlaps the permission prompt.
    const detecting = (options.loadDetector ?? loadDetector)();
    detecting.catch(() => undefined);
    let opened: MediaStream;
    try {
      opened = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
    } catch (error) {
      return fail(cameraFailure(error));
    }
    if (stopped) {
      for (const track of opened.getTracks()) track.stop();
      return;
    }
    stream = opened;
    let detector: Detector;
    try {
      detector = await detecting;
    } catch {
      return fail("decoder_failed");
    }
    if (stopped) return;
    options.video.srcObject = stream;
    await options.video.play().catch(() => undefined);

    const tick = async () => {
      if (stopped) return;
      let found: string | null = null;
      try {
        if (options.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
          for (const detection of await detector.detect(options.video)) {
            found = normaliseScannedBarcode(detection.format, detection.rawValue);
            if (found) break;
          }
        }
      } catch {
        return fail("decoder_failed");
      }
      if (stopped) return;
      const accepted = confirm(found);
      if (accepted) {
        stop();
        options.onCode(accepted);
        return;
      }
      timer = setTimeout(tick, FRAME_INTERVAL_MS);
    };
    void tick();
  })();

  return { stop };
}
