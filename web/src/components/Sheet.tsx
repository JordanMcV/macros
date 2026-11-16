import { type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { focusElement } from "../lib/focus.ts";
import { useSheetFocus } from "../lib/sheet.ts";

// A bottom sheet with Close and the title in a fixed bar, a body that scrolls, and the main action
// pinned at the bottom. Focus moves to the title when the sheet opens.
export function Sheet({
  title,
  subtitle,
  aside,
  footer,
  onClose,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  // The right side of the bar, for example an Edit link.
  aside?: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const { sheet, layer, close, onKeyDown } = useSheetFocus(onClose);

  useEffect(() => focusElement(heading.current), []);

  return createPortal(
    <div className="sheet-layer" ref={layer}>
      <div className="sheet-backdrop" aria-hidden="true" onClick={close} />
      <section
        ref={sheet}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="sheet sheet--split"
        onKeyDown={onKeyDown}
      >
        <div className="sheet__nav">
          <button type="button" className="btn btn--tint-text" onClick={close}>
            Close
          </button>
          <h2 id={titleId} ref={heading} tabIndex={-1}>
            {title}
          </h2>
          {aside ?? <span />}
        </div>
        {subtitle && <p className="sheet__subtitle">{subtitle}</p>}
        <div className="sheet__body">{children}</div>
        <div className="sheet__footer">{footer}</div>
      </section>
    </div>,
    document.body,
  );
}
