import { type ReactNode, useState } from "react";
import { expiresIn } from "../lib/format.ts";
import { AlertIcon, CheckIcon, LogoMark } from "./icons.tsx";

export function Brand() {
  return (
    <div className="brand">
      <LogoMark />
      <span>macros</span>
    </div>
  );
}

export function ErrorMessage({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p role="alert" className="message message--error">
      <AlertIcon size={16} />
      <span>{children}</span>
    </p>
  );
}

export function SuccessMessage({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="message message--success">
      <CheckIcon size={16} />
      <span>{children}</span>
    </p>
  );
}

export function WarningNotice({ children }: { children: ReactNode }) {
  return (
    <p className="notice notice--warning">
      <AlertIcon size={18} />
      <span>{children}</span>
    </p>
  );
}

export function Details({ rows }: { rows: [label: string, value: ReactNode][] }) {
  return (
    <dl className="details">
      {rows.map(([label, value]) => (
        <div className="details__row" key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

// Shows a link with a code once, with a copy button. The code is never shown again.
export function IssuedLinkBox({ label, url, expiresAt }: { label: string; url: string; expiresAt: string }) {
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  };
  return (
    <div className="stack">
      <div className="issued-link">
        <span className="small muted">
          {label}, expires {expiresIn(expiresAt)}. It is shown only once.
        </span>
        <code>{url}</code>
      </div>
      <div className="button-row button-row--center">
        <button type="button" className="btn btn--small" onClick={onCopy}>
          Copy link
        </button>
        <span role="status" className="small muted">
          {copy === "copied" && "Link copied."}
          {copy === "failed" && "Copy did not work. Select the link and copy it by hand."}
        </span>
      </div>
    </div>
  );
}

export function Loading({ label = "Loading" }: { label?: string }) {
  return (
    <p role="status" className="muted">
      {label}…
    </p>
  );
}
