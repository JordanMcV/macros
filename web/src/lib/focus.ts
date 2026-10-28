import { useEffect, useRef } from "react";

// Moves focus to an element that is not focusable by default, such as a heading.
export function focusElement(element: HTMLElement | null | undefined) {
  if (!element) return;
  if (!element.hasAttribute("tabindex") && element.tabIndex < 0) element.setAttribute("tabindex", "-1");
  element.focus();
}

export const focusPageHeading = () =>
  focusElement(document.querySelector<HTMLElement>("h1") ?? document.querySelector<HTMLElement>("main"));

// Runs `effect` after a render in which `key` changed. A StrictMode remount does not count as a
// change, unlike a "mounted" flag.
export function useOnChange(key: string, effect: (previous: string) => void) {
  const previous = useRef(key);
  useEffect(() => {
    if (previous.current === key) return;
    const before = previous.current;
    previous.current = key;
    effect(before);
  });
}
