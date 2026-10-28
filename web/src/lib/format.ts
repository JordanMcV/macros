const DAY_MS = 86_400_000;

const dateFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric" });
const shortFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

// "26 October 2026"
export const formatDate = (iso: string) => dateFormat.format(new Date(iso));

// "28 Oct 09:14"
export function formatShortDateTime(iso: string) {
  const parts = Object.fromEntries(
    shortFormat.formatToParts(new Date(iso)).map((part) => [part.type, part.value]),
  );
  return `${parts.day} ${parts.month} ${parts.hour}:${parts.minute}`;
}

const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;

// "12 minutes ago", "today", "yesterday", "3 days ago", or a date.
export function timeAgo(iso: string, now = new Date()) {
  const then = new Date(iso);
  const minutes = Math.floor((now.getTime() - then.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const days = Math.round((startOfDay(now) - startOfDay(then)) / DAY_MS);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  return formatDate(iso);
}

// "in 10 minutes" for short-lived links, "on 4 November 2026" for invites.
export function expiresIn(iso: string, now = new Date()) {
  const minutes = Math.ceil((new Date(iso).getTime() - now.getTime()) / 60_000);
  if (minutes <= 0) return "now";
  if (minutes < 120) return `in ${plural(minutes, "minute")}`;
  return `on ${formatDate(iso)}`;
}
