// What the address bar held when the page loaded. Read once, before the router or React touch the
// URL. The link code lives only here, in memory: the fragment is removed at once, so no render,
// history entry, or later script sees it. The raw query stays as the server signed it, because the
// router reserialises the query it shows.
interface BootLocation {
  pathname: string;
  search: string;
  linkCode: string | null;
}

let boot: BootLocation = { pathname: "/", search: "", linkCode: null };

export function captureBootLocation() {
  const { pathname, search, hash } = window.location;
  boot = { pathname, search, linkCode: new URLSearchParams(hash.slice(1)).get("code") };
  if (hash) window.history.replaceState(window.history.state, "", pathname + search);
}

export const bootLinkCode = () => boot.linkCode;

// The query string exactly as it arrived, for the page the browser loaded. A page reached inside
// the SPA gets nothing: Better Auth always sends a full-page redirect with its signed query.
export const bootSearchFor = (pathname: string) => (pathname === boot.pathname ? boot.search : "");
