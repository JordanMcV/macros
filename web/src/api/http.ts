export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export const isApiError = (error: unknown, status?: number): error is ApiError =>
  error instanceof ApiError && (status === undefined || error.status === status);

type Method = "GET" | "POST" | "PATCH" | "DELETE";

// Both error shapes reach the SPA: the app's own routes send { error }, Better Auth sends
// { code, message }, and its OAuth endpoints send { error, error_description }.
async function toApiError(response: Response) {
  const data = (await response.json().catch(() => ({}))) as {
    error?: string;
    error_description?: string;
    code?: string;
    message?: string;
  };
  const code = data.error ?? data.code ?? `http_${response.status}`;
  return new ApiError(response.status, code, data.error_description ?? data.message ?? code);
}

export async function send(method: Method, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { accept: "application/json" };
  const init: RequestInit = { method, credentials: "same-origin", headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiError(0, "network_error", "network_error");
  }
  if (!response.ok) throw await toApiError(response);
  return response;
}

export async function request<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const response = await send(method, path, body);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}
