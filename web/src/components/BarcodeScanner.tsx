import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type ScanFailure, startScan } from "../lib/scanner.ts";
import { useSheetFocus } from "../lib/sheet.ts";
import { CameraOffIcon, CloseIcon } from "./icons.tsx";

const FAILURE_TEXT: Record<ScanFailure, { title: string; body: string; retry: boolean }> = {
  denied: {
    title: "The camera is blocked for macros",
    body: "To scan, allow the camera for this site. In Safari, tap the page menu next to the address, then Website Settings, then set Camera to Allow.",
    retry: true,
  },
  no_camera: {
    title: "This device has no camera",
    body: "Type the barcode from the pack instead.",
    retry: false,
  },
  unsupported: {
    title: "This browser cannot scan",
    body: "Type the barcode from the pack instead.",
    retry: false,
  },
  camera_failed: {
    title: "The scanner did not start",
    body: "Try again. If it fails again, type the barcode.",
    retry: true,
  },
  decoder_failed: {
    title: "The scanner did not start",
    body: "Try again. If it fails again, type the barcode.",
    retry: true,
  },
};

// A full-screen dialog over the page. It reads the live camera and takes no photos (lib/scanner.ts).
export function BarcodeScanner({
  onCode,
  onClose,
  onType,
}: {
  onCode: (barcode: string) => void;
  onClose: () => void;
  // "Type the barcode": closes the scanner, and the page moves focus to its search field.
  onType: () => void;
}) {
  const titleId = useId();
  const video = useRef<HTMLVideoElement>(null);
  const alert = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [failure, setFailure] = useState<ScanFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { sheet, layer, close, onKeyDown } = useSheetFocus(onClose);
  const handlers = useRef({ onCode, close });
  handlers.current = { onCode, close };

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt starts a new session.
  useEffect(() => {
    if (!video.current) return;
    const session = startScan({
      video: video.current,
      onCode: (barcode) => {
        handlers.current.onCode(barcode);
        handlers.current.close();
      },
      onFailure: setFailure,
    });
    return () => session.stop();
  }, [attempt]);

  useEffect(() => {
    if (failure) alert.current?.focus();
    else closeButton.current?.focus();
  }, [failure]);

  const typeInstead = () => {
    close();
    onType();
  };
  const text = failure ? FAILURE_TEXT[failure] : null;

  return createPortal(
    <div className="scanner-layer" ref={layer}>
      <section
        ref={sheet}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={text ? "scanner scanner--failed" : "scanner"}
        onKeyDown={onKeyDown}
      >
        {/* Kept mounted while it fails, so Try again reuses the element. */}
        <video ref={video} className="scanner__video" muted playsInline hidden={text !== null} />
        <div className="scanner__bar">
          <button
            type="button"
            ref={closeButton}
            className="btn btn--icon scanner__close"
            aria-label="Close the scanner"
            onClick={close}
          >
            <CloseIcon size={22} />
          </button>
          <h2 id={titleId}>Scan a barcode</h2>
        </div>

        {text ? (
          <div className="scanner__body">
            <section ref={alert} role="alert" tabIndex={-1} className="card card--padded scanner__failure">
              <div className="scanner__failure-head">
                <CameraOffIcon size={22} />
                <h3>{text.title}</h3>
              </div>
              <p className="text-14 muted">{text.body}</p>
            </section>
            <div className="stack stack--10">
              <button type="button" className="btn btn--primary btn--medium btn--block" onClick={typeInstead}>
                Type the barcode
              </button>
              {text.retry && (
                <button
                  type="button"
                  className="btn btn--small btn--block"
                  onClick={() => {
                    setFailure(null);
                    setAttempt((count) => count + 1);
                  }}
                >
                  Try again
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="scanner__stage">
              <div className="scanner__frame" aria-hidden="true">
                <span className="scanner__corner scanner__corner--tl" />
                <span className="scanner__corner scanner__corner--tr" />
                <span className="scanner__corner scanner__corner--bl" />
                <span className="scanner__corner scanner__corner--br" />
                <span className="scanner__line" />
              </div>
              <p className="scanner__hint" role="status">
                Hold the barcode inside the frame
              </p>
            </div>
            <div className="scanner__foot">
              <p className="scanner__privacy">The app takes no photos. The camera turns off after a scan.</p>
              <button
                type="button"
                className="btn btn--medium btn--block scanner__type"
                onClick={typeInstead}
              >
                Type the barcode instead
              </button>
            </div>
          </>
        )}
      </section>
    </div>,
    document.body,
  );
}
