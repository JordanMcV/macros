import { type KeyboardEvent, useEffect, useRef } from "react";

const FOCUSABLE = "button:not(:disabled), input:not(:disabled), a[href], select:not(:disabled)";

// Focus stays in the sheet while it is open: the page behind it is inert, Tab wraps at both ends, and
// focus that falls out of the sheet (for example from a control that disappears) goes back into it.
// close() releases the page first, so the caller can move focus back to it.
export function useSheetFocus(onClose: () => void) {
  const sheet = useRef<HTMLElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const release = useRef(() => {});

  useEffect(() => {
    const others = [...document.body.children].filter(
      (element): element is HTMLElement => element instanceof HTMLElement && element !== layer.current,
    );
    const before = others.map((element) => element.hasAttribute("inert"));
    for (const element of others) element.setAttribute("inert", "");
    const keepFocus = () => {
      if (sheet.current && !sheet.current.contains(document.activeElement)) {
        sheet.current.querySelector<HTMLElement>(FOCUSABLE)?.focus();
      }
    };
    const onFocusOut = () => requestAnimationFrame(keepFocus);
    document.addEventListener("focusout", onFocusOut);
    let released = false;
    release.current = () => {
      if (released) return;
      released = true;
      document.removeEventListener("focusout", onFocusOut);
      others.forEach((element, index) => {
        if (!before[index]) element.removeAttribute("inert");
      });
    };
    return () => release.current();
  }, []);

  const close = () => {
    release.current();
    onClose();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "Tab" || !sheet.current) return;
    // The controls change while the sheet is open, so each key press reads them again.
    const focusable = [...sheet.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };
  return { sheet, layer, close, onKeyDown };
}
