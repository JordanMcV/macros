import { execFile } from "node:child_process";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export const WEB_LIMITS = {
  searches: 2,
  // Each page of a long document counts as one fetch.
  fetches: 4,
  pageChars: 15_000,
  maxBytes: 5_000_000,
  timeoutMs: 20_000,
  redirects: 5,
  cacheMs: 24 * 60 * 60_000,
  cacheEntries: 200,
  searchResults: 5,
};

const USER_AGENT = "macros-assistant/1.0 (nutrition lookup)";

export interface FetchedPage {
  status: number;
  // The final URL after redirects.
  url: string;
  text: string;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebDeps {
  fetchPage(url: string, signal: AbortSignal): Promise<FetchedPage>;
  search(query: string, signal: AbortSignal): Promise<{ results: SearchResult[]; cost: number }>;
}

// Addresses the server must never reach: its own network, the tailnet, and anything not public.
const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED.addSubnet(network, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  // An IPv4-mapped IPv6 address reaches the IPv4 address inside it.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPublicAddress(mapped[1] as string);
  // The same in hex form; there is no reason to reach a public host that way.
  if (/^::ffff:/i.test(address)) return false;
  const family = isIP(address);
  if (family === 0) return false;
  return !BLOCKED.check(address, family === 4 ? "ipv4" : "ipv6");
}

// Resolves like dns.lookup, but fails when any address is not public. https.request calls it for
// every connection, so a redirect or a DNS answer that changes between checks is caught too.
function publicLookup(
  hostname: string,
  options: object,
  callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    const list = addresses as LookupAddress[];
    if (list.length === 0 || list.some((entry) => !isPublicAddress(entry.address))) {
      const blocked: NodeJS.ErrnoException = new Error("Address is not public");
      blocked.code = "EBLOCKED";
      return callback(blocked, []);
    }
    if ((options as { all?: boolean }).all) return callback(null, list);
    const first = list[0] as LookupAddress;
    callback(null, first.address, first.family);
  });
}

export function checkUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;
  // A literal address skips DNS, so check it here.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) return null;
  return url;
}

interface RawResponse {
  status: number;
  location: string | null;
  contentType: string;
  body: Buffer;
}

function get(url: URL, signal: AbortSignal): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "GET",
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/pdf;q=0.9,*/*;q=0.5" },
        lookup: publicLookup as never,
        signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > WEB_LIMITS.maxBytes) {
            req.destroy(new Error("too_large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            location: typeof res.headers.location === "string" ? res.headers.location : null,
            contentType: res.headers["content-type"] ?? "",
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function htmlToText(html: string, base: string): string {
  return html
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<a\b[^>]*?href\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi,
      (_match, href: string, label) => {
        let absolute = href;
        try {
          absolute = new URL(href, base).toString();
        } catch {}
        return ` ${label} [${absolute}] `;
      },
    )
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d|\/td|\/th|\/section|\/article)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
      if (code.startsWith("#x") || code.startsWith("#X"))
        return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
      if (code.startsWith("#")) return String.fromCodePoint(Number(code.slice(1)));
      return ENTITIES[code.toLowerCase()] ?? match;
    })
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

const run = promisify(execFile);

// pdftotext -layout keeps table rows on one line, which the lookup benchmark depends on.
export async function pdfToText(bytes: Buffer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "macros-pdf-"));
  try {
    const file = join(dir, "in.pdf");
    await writeFile(file, bytes);
    const { stdout } = await run("pdftotext", ["-layout", "-enc", "UTF-8", file, "-"], {
      timeout: 15_000,
      maxBuffer: 20_000_000,
    });
    return stdout.replace(/ {3,}/g, "  ").replace(/\n\s*\n+/g, "\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function fetchPublicPage(raw: string, signal: AbortSignal): Promise<FetchedPage> {
  let url = checkUrl(raw);
  if (!url) return { status: 0, url: raw, text: "Only public https URLs can be fetched." };
  const timed = AbortSignal.any([signal, AbortSignal.timeout(WEB_LIMITS.timeoutMs)]);
  for (let hop = 0; hop <= WEB_LIMITS.redirects; hop++) {
    const response = await get(url, timed);
    if (response.status >= 300 && response.status < 400 && response.location) {
      const next = checkUrl(new URL(response.location, url).toString());
      if (!next)
        return { status: 0, url: url.toString(), text: "Redirected to a URL that cannot be fetched." };
      url = next;
      continue;
    }
    const isPdf = response.contentType.includes("pdf") || response.body.subarray(0, 5).toString() === "%PDF-";
    const text = isPdf
      ? await pdfToText(response.body)
      : htmlToText(response.body.toString("utf8"), url.toString());
    return { status: response.status, url: url.toString(), text };
  }
  return { status: 0, url: url.toString(), text: "Too many redirects." };
}

// A small cache in front of a fetcher: the same page asked twice in a day is fetched once.
export function cachedFetcher(
  fetcher: WebDeps["fetchPage"],
  now: () => number = Date.now,
): WebDeps["fetchPage"] {
  const cache = new Map<string, { at: number; page: FetchedPage }>();
  return async (url, signal) => {
    const hit = cache.get(url);
    if (hit && now() - hit.at < WEB_LIMITS.cacheMs) return hit.page;
    const page = await fetcher(url, signal);
    if (page.status >= 200 && page.status < 300) {
      if (cache.size >= WEB_LIMITS.cacheEntries) cache.delete(cache.keys().next().value as string);
      cache.set(url, { at: now(), page });
    }
    return page;
  };
}

// One search through the OpenRouter web plugin. Only the cited results go to the assistant.
export function openRouterSearch(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
}): WebDeps["search"] {
  return async (query, signal) => {
    const response = await fetch(`${options.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify({
        model: options.model,
        plugins: [{ id: "web", max_results: WEB_LIMITS.searchResults }],
        messages: [{ role: "user", content: query }],
        max_tokens: 16,
        usage: { include: true },
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(WEB_LIMITS.timeoutMs)]),
    });
    const body = (await response.json().catch(() => ({}))) as {
      usage?: { cost?: number };
      choices?: {
        message?: { annotations?: { url_citation?: { url?: string; title?: string; content?: string } }[] };
      }[];
    };
    const cost = body.usage?.cost ?? 0;
    if (!response.ok) throw Object.assign(new Error(`search failed: ${response.status}`), { cost });
    const results = (body.choices?.[0]?.message?.annotations ?? []).flatMap((annotation) => {
      const citation = annotation.url_citation;
      return citation?.url
        ? [
            {
              title: citation.title ?? "",
              url: citation.url,
              snippet: (citation.content ?? "").slice(0, 300),
            },
          ]
        : [];
    });
    return { results, cost };
  };
}
