type Fetchable = {
  request: (path: string, init?: RequestInit, env?: object) => Response | Promise<Response>;
};

// Each browser gets its own client address, as separate devices would, so per-IP limits apply per browser.
const randomIp = () => `198.18.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`;

// A minimal browser: one cookie jar, same-origin headers, and JSON helpers over app.request().
export class TestBrowser {
  readonly cookies = new Map<string, string>();

  private readonly app: Fetchable;
  readonly origin: string;
  readonly ip: string;

  constructor(app: Fetchable, origin: string, ip = randomIp()) {
    this.app = app;
    this.origin = origin;
    this.ip = ip;
  }

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", this.origin);
    headers.set("sec-fetch-site", "same-origin");
    if (this.cookies.size) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await this.app.request(
      path,
      { ...init, headers, redirect: "manual" },
      { incoming: { socket: { remoteAddress: this.ip } } },
    );
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      const index = pair.indexOf("=");
      const name = pair.slice(0, index);
      const value = pair.slice(index + 1);
      if (value === "" || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  async json<T = any>(
    path: string,
    body?: unknown,
    init: RequestInit = {},
  ): Promise<{ status: number; body: T }> {
    const res = await this.fetch(
      path,
      body === undefined
        ? init
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            ...init,
          },
    );
    return { status: res.status, body: (await res.json().catch(() => null)) as T };
  }
}
