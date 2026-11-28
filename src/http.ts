import type { Logger } from "./log.js";
import { sleep, stripTrailingSlashes } from "./utils.js";

/** 401/403 from either side: a hard stop, never retried, never routed around. */
export class AuthError extends Error {
  readonly status: number;
  constructor(side: string, status: number) {
    super(`${side} rejected the API key (${status})`);
    this.name = "AuthError";
    this.status = status;
  }
}

/** Any other failed request: the API's error body (name/message) plus the status; status 0 is a network failure. */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  /**
   * The request was sent once and not again because it may have written something (a POST or
   * PATCH that failed with a 5xx, a timeout or a lost connection). The caller records it as a
   * failure; a re-run picks it up.
   */
  readonly sentOnce: boolean;
  constructor(
    status: number,
    name: string,
    message: string,
    body: unknown = null,
    sentOnce = false,
  ) {
    super(message);
    this.name = name;
    this.status = status;
    this.body = body;
    this.sentOnce = sentOnce;
  }
}

/**
 * A cursor walk that stopped moving: the server answered the same page for a
 * new `after`, or the walk ran past MAX_PAGES. Thrown instead of looping
 * forever on duplicates; the list is never silently truncated.
 */
export class PaginationError extends Error {
  constructor(path: string, after: string | undefined, reason: string) {
    super(`${path}: ${reason} (cursor after=${after ?? "none"})`);
    this.name = "PaginationError";
  }
}

export const MAX_PAGES = 100_000;

/**
 * The items of one page of a cursor walk. An answer without a `data` array is
 * not a list page: thrown, never read as an empty page that ends the walk.
 */
export function pageItems<T>(path: string, body: unknown, after: string | undefined): T[] {
  const data =
    typeof body === "object" && body !== null ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(data))
    throw new PaginationError(path, after, "the list page has no data array");
  return data as T[];
}

/**
 * The cursor to continue after: the id of the page's last item, a non-empty
 * string. Without one the walk cannot go on, and would otherwise ask for the
 * first page again.
 */
export function nextCursor(
  path: string,
  page: readonly unknown[],
  after: string | undefined,
): string {
  const last = page.at(-1);
  const id = typeof last === "object" && last !== null ? (last as { id?: unknown }).id : undefined;
  if (typeof id !== "string" || id === "") {
    throw new PaginationError(
      path,
      after,
      "the last item of the list page has no id to continue from",
    );
  }
  return id;
}

/**
 * One check per page of a cursor walk. A server that ignores `after` hands the
 * first page back forever; every page must move the cursor and bring new ids.
 */
export function cursorGuard(
  path: string,
  maxPages = MAX_PAGES,
): (page: readonly { id: string }[], after: string | undefined) => void {
  const seen = new Set<string>();
  let pages = 0;
  return (page, after) => {
    pages += 1;
    if (pages > maxPages) {
      throw new PaginationError(path, after, `more than ${maxPages} pages walked`);
    }
    if (after !== undefined && page.length > 0 && page[page.length - 1]?.id === after) {
      throw new PaginationError(
        path,
        after,
        "the page ends at the cursor it was asked to start after; the API ignored `after`",
      );
    }
    if (page.length > 0 && page.every((row) => seen.has(row.id))) {
      throw new PaginationError(path, after, "the page holds only ids already listed");
    }
    for (const row of page) seen.add(row.id);
  };
}

/**
 * A path from a template: every value goes in as one encoded segment (`a/b` or `a b` cannot add a
 * segment or leave the route). `http` refuses an empty, `.` or `..` segment before sending.
 */
export const route = (strings: TemplateStringsArray, ...values: string[]): string =>
  strings.reduce(
    (out, text, i) => out + text + (i < values.length ? encodeURIComponent(values[i] ?? "") : ""),
    "",
  );

/** The request path's segments that would send the request somewhere else than named: empty, `.` or `..`. */
function badSegment(pathname: string): string | null {
  for (const segment of pathname.split("/").slice(1)) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // Left as it is: the server will refuse a malformed escape on its own.
    }
    if (decoded === "" || decoded === "." || decoded === "..")
      return decoded === "" ? "an empty one" : `\`${decoded}\``;
  }
  return null;
}

/** Header values are visible ASCII, space and tab; anything else cannot be sent as a header. */
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;

/** A request that was not sent because of what it holds; says where, never what (a header may be the API key). */
export class RequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "invalid_request";
  }
}

export interface HttpResponse<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined> | undefined;
  headers?: Record<string, string> | undefined;
  /**
   * A POST that only reads, or that repeats harmlessly: it may be retried after a 5xx, a
   * timeout or a lost connection like a GET. Without it a POST or PATCH is sent once.
   */
  idempotent?: boolean | undefined;
}

export interface Http {
  get<T = unknown>(path: string, options?: RequestOptions): Promise<HttpResponse<T>>;
  post<T = unknown>(
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<HttpResponse<T>>;
  patch<T = unknown>(
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<HttpResponse<T>>;
  delete<T = unknown>(path: string, options?: RequestOptions): Promise<HttpResponse<T>>;
}

/** What createHttp returns: the request methods plus the pacing controls the session uses. */
export interface HttpClient extends Http {
  /** The last `ratelimit-limit` header seen (Resend: requests per second per team); null until a response carries one. */
  readonly rateLimit: number | null;
  /** Re-paces the client; the header-driven throttle keeps applying on top. */
  setRps(rps: number): void;
}

export interface HttpOptions {
  baseUrl: string;
  token: string;
  userAgent: string;
  /**
   * Requests per second; a request starts at most every 1000/rps ms. A 429
   * halves the effective rate, which climbs back one req/s per clean second.
   */
  rps: number;
  /** Attempts for 5xx and network failures of a request that may be repeated (backoff 1s, 2s, 4s, 8s). */
  maxAttempts?: number | undefined;
  /** Attempts for 429 (wait per retry-after / ratelimit-reset, 2s without either). */
  rateLimitAttempts?: number | undefined;
  log: Logger;
  /** Names the side in messages: "Resend" / "BillionSend". */
  name: string;
  /** Refuse every non-GET method — the guarantee that the source is never written. */
  readOnly?: boolean | undefined;
  timeoutMs?: number | undefined;
  fetch?: typeof fetch | undefined;
}

const MAX_WAIT_MS = 120_000;
/** A 429 that asks for more than this is an error, not a wait. */
const MAX_RETRY_AFTER_MS = 60_000;
/**
 * Methods that may be sent again after a 5xx, a timeout or a lost connection, because the first try
 * writing something changes nothing the second would not. A POST or PATCH may have written, so it
 * is sent once and a failure is recorded; a re-run picks up where it stopped. (A 429 is different:
 * the API refuses it before it writes anything, so every method waits and retries.)
 */
const REPEATABLE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "PUT", "DELETE"]);
/**
 * Requests left in the window at which acquire() waits for the reset. The
 * window is the team's, shared with its production sending, so the last
 * slots are left to the app rather than spent here.
 */
const REMAINING_RESERVE = 2;

const clampWait = (ms: number): number => Math.min(MAX_WAIT_MS, Math.max(0, ms));

/** A numeric header, or null when absent or not a number. */
function headerNumber(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** Milliseconds to wait per `retry-after` (seconds or HTTP date) or `ratelimit-reset` (seconds); null without either. */
export function retryAfterMs(headers: Headers, now = Date.now()): number | null {
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return clampWait(seconds * 1000);
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return clampWait(date - now);
  }
  const reset = headerNumber(headers, "ratelimit-reset");
  return reset === null ? null : clampWait(reset * 1000);
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const seconds = (ms: number): string => `${Math.round(ms / 100) / 10}s`;

/**
 * Node's fetch rejects with a bare `TypeError: fetch failed`; the DNS/TCP/TLS
 * reason (ECONNREFUSED 10.0.0.5:3000, ENOTFOUND, self-signed certificate) sits
 * in `cause`.
 */
export function networkReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = (error as { cause?: unknown }).cause as
    | { code?: unknown; message?: unknown; address?: unknown; port?: unknown }
    | null
    | undefined;
  if (cause === null || cause === undefined) return message;
  let detail: string | null = null;
  if (typeof cause.code === "string") {
    const where =
      typeof cause.address === "string"
        ? ` ${cause.address}${cause.port === undefined ? "" : `:${String(cause.port)}`}`
        : "";
    detail = `${cause.code}${where}`;
  } else if (typeof cause.message === "string") {
    detail = cause.message;
  }
  return detail === null ? message : `${message} (${detail})`;
}

const isPlanLimit = (body: unknown): boolean =>
  (body as { name?: unknown } | null)?.name === "plan_limit_reached";

export function createHttp(options: HttpOptions): HttpClient {
  const {
    name,
    log,
    maxAttempts = 5,
    rateLimitAttempts = 8,
    timeoutMs = 30_000,
    fetch: fetchFn = globalThis.fetch,
  } = options;
  const base = stripTrailingSlashes(options.baseUrl);
  let targetRps = options.rps;
  let rps = targetRps;
  let rampedAt = 0;
  let nextSlot = 0;
  let holdUntil = 0;
  let rateLimit: number | null = null;

  /** The effective rate: recovers one req/s per second since the last 429 (or step) until it meets the target. */
  const currentRps = (now: number): number => {
    if (rps < targetRps) {
      const steps = Math.floor((now - rampedAt) / 1000);
      if (steps > 0) {
        rps = Math.min(targetRps, rps + steps);
        rampedAt += steps * 1000;
      }
    }
    return rps;
  };
  const acquire = async (): Promise<void> => {
    const now = Date.now();
    const at = Math.max(now, nextSlot, holdUntil);
    nextSlot = at + 1000 / currentRps(now);
    if (at > now) await sleep(at - now);
  };
  const readRateHeaders = (headers: Headers): void => {
    const limit = headerNumber(headers, "ratelimit-limit");
    if (limit !== null && limit > 0) rateLimit = limit;
    const remaining = headerNumber(headers, "ratelimit-remaining");
    const reset = headerNumber(headers, "ratelimit-reset");
    if (remaining !== null && reset !== null && remaining <= REMAINING_RESERVE) {
      holdUntil = Math.max(holdUntil, Date.now() + clampWait(reset * 1000));
    }
  };

  async function request<T>(
    method: string,
    path: string,
    body: unknown,
    { query, headers: extraHeaders, idempotent = false }: RequestOptions = {},
  ): Promise<HttpResponse<T>> {
    if (options.readOnly === true && method !== "GET") {
      throw new Error(`${name} is read-only for this tool; refusing ${method} ${path}`);
    }
    const rawPath = path.startsWith("/") ? path : `/${path}`;
    const bad = badSegment(rawPath.split("?")[0] ?? rawPath);
    if (bad !== null) {
      throw new RequestError(
        `${name}: ${method} ${rawPath.split("?")[0]} has ${bad} as a path segment; an id is missing or not an id`,
      );
    }
    const url = new URL(base + rawPath);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const label = `${method} ${url.pathname}${url.search}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.token}`,
      "user-agent": options.userAgent,
      accept: "application/json",
      // A FormData body sets its own multipart content type, boundary included; bytes name theirs in `headers`.
      ...(body === undefined || body instanceof FormData || body instanceof Uint8Array
        ? {}
        : { "content-type": "application/json" }),
      ...extraHeaders,
    };
    for (const [header, value] of Object.entries(headers)) {
      if (!HEADER_VALUE.test(value)) {
        throw new RequestError(
          `${name}: the ${header} header holds a character a header cannot carry (only printable ASCII is allowed)${header === "authorization" ? "; check the API key for a stray line break or non-ASCII character" : ""}`,
        );
      }
    }
    const init: RequestInit = {
      method,
      headers,
      ...(body === undefined
        ? {}
        : {
            body:
              body instanceof FormData || body instanceof Uint8Array ? body : JSON.stringify(body),
          }),
    };

    const repeatable = idempotent || REPEATABLE_METHODS.has(method);
    let rateLimited = 0;
    let failures = 0;
    for (;;) {
      await acquire();
      const started = Date.now();
      let response: Response;
      try {
        response = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        const reason = networkReason(error);
        failures += 1;
        if (!repeatable || failures >= maxAttempts) {
          const hint =
            name === "BillionSend"
              ? "check --to-url / BILLIONSEND_BASE_URL"
              : `check your network to ${url.host}`;
          throw new ApiError(
            0,
            "network_error",
            `${name}: ${label} failed ${failures} times — ${reason}; ${hint}`,
            null,
            !repeatable,
          );
        }
        const wait = 1000 * 2 ** (failures - 1);
        log.warn(`retry ${failures + 1}/${maxAttempts} in ${seconds(wait)} — ${name} ${reason}`);
        await sleep(wait);
        continue;
      }
      log.debug(`${label} → ${response.status} (${Date.now() - started} ms)`);
      readRateHeaders(response.headers);
      const parsed = await parseBody(response);
      const { status } = response;
      // 403 is a key problem except when the API names a plan limit (a domain past the plan's cap).
      if (status === 401 || (status === 403 && !isPlanLimit(parsed))) {
        throw new AuthError(name, status);
      }
      if (status === 429) {
        rateLimited += 1;
        if (rateLimited >= rateLimitAttempts) {
          throw new ApiError(
            429,
            "rate_limit_exceeded",
            `${name} kept rate limiting ${label} after ${rateLimited} attempts`,
            parsed,
          );
        }
        const wait = retryAfterMs(response.headers) ?? 2000;
        if (wait > MAX_RETRY_AFTER_MS) {
          throw new ApiError(
            429,
            "rate_limit_exceeded",
            `${name} asks to wait ${Math.round(wait / 1000)}s after rate limiting ${label}; not waiting more than ${MAX_RETRY_AFTER_MS / 1000}s`,
            parsed,
          );
        }
        rps = Math.max(1, rps / 2);
        rampedAt = Date.now();
        log.warn(
          `retry ${rateLimited + 1}/${rateLimitAttempts} in ${seconds(wait)} — ${name} 429 · slowing to ${Math.round(rps * 10) / 10} req/s`,
        );
        await sleep(wait);
        continue;
      }
      if (status >= 500) {
        failures += 1;
        if (!repeatable || failures >= maxAttempts) {
          throw new ApiError(
            status,
            "server_error",
            `${name} answered ${status} to ${label}${failures > 1 ? ` ${failures} times` : ""}${repeatable ? "" : "; it is not sent again, because it may have been written (run again to continue)"}`,
            parsed,
            !repeatable,
          );
        }
        const wait = 1000 * 2 ** (failures - 1);
        log.warn(`retry ${failures + 1}/${maxAttempts} in ${seconds(wait)} — ${name} ${status}`);
        await sleep(wait);
        continue;
      }
      if (status >= 400) {
        const error = (parsed ?? {}) as { name?: unknown; message?: unknown };
        throw new ApiError(
          status,
          typeof error.name === "string" ? error.name : "http_error",
          typeof error.message === "string"
            ? `${name}: ${error.message} (${status} on ${label})`
            : `${name} answered ${status} to ${label}`,
          parsed,
        );
      }
      return { status, body: parsed as T, headers: response.headers };
    }
  }

  return {
    get rateLimit() {
      return rateLimit;
    },
    setRps(next) {
      // An unthrottled client follows the new target; one recovering from a 429 keeps climbing towards it.
      rps = rps >= targetRps ? next : Math.min(rps, next);
      targetRps = next;
    },
    get: (path, options) => request("GET", path, undefined, options),
    post: (path, body, options) => request("POST", path, body, options),
    patch: (path, body, options) => request("PATCH", path, body, options),
    delete: (path, options) => request("DELETE", path, undefined, options),
  };
}
