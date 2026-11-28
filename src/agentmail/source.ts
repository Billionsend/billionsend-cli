import { type Http, route } from "../http.js";
import type { Logger } from "../log.js";

/*
 * Reads an AgentMail account over its REST API (https://docs.agentmail.to/api-reference,
 * read 2026-11-28): only GETs, every list paged with `limit` and `page_token`.
 * The shapes below keep the fields the migration uses.
 */

export const AGENTMAIL_BASE_URL_ENV = "AGENTMAIL_BASE_URL";
export const AGENTMAIL_BASE_URL = "https://api.agentmail.to";

export const agentmailBaseUrl = (env: NodeJS.ProcessEnv = process.env): string =>
  env[AGENTMAIL_BASE_URL_ENV] || AGENTMAIL_BASE_URL;

export interface AmInbox {
  pod_id?: string;
  inbox_id: string;
  email: string;
  display_name?: string;
  status?: "active" | "deactivated";
  deactivate_at?: string;
  signature?: { text: string; html?: string };
  metadata?: Record<string, string | number | boolean>;
  created_at: string;
}

export interface AmDomain {
  domain_id: string;
  domain: string;
  status?: string;
  subdomains_enabled?: boolean;
  inbound_enabled?: boolean;
  tracking_enabled?: boolean;
  feedback_enabled?: boolean;
  pod_id?: string;
}

export type AmDirection = "send" | "receive" | "reply";
export type AmListType = "allow" | "block";

export interface AmEntry {
  direction: AmDirection;
  list_type: AmListType;
  entry: string;
  entry_type: "email" | "domain";
  reason?: string;
  read_only?: boolean;
}

export interface AmWebhook {
  webhook_id: string;
  url: string;
  secret: string;
  enabled: boolean;
  event_types?: string[];
  inbox_ids?: string[];
  pod_ids?: string[];
}

export interface AmThreadItem {
  inbox_id: string;
  thread_id: string;
  labels: string[];
  timestamp: string;
  message_count: number;
  subject?: string;
}

export interface AmMessageItem {
  inbox_id: string;
  thread_id: string;
  message_id: string;
  labels: string[];
  timestamp: string;
  from: string;
  to: string[];
  size: number;
  subject?: string;
}

/** A list scope: the whole organization, one pod or one inbox (a narrower scope overrides a broader one). */
export type AmScope = { kind: "org" } | { kind: "inbox"; inboxId: string };

/** Bytes of one raw message, or why they cannot be had. */
export type RawResult = { ok: true; raw: Uint8Array } | { ok: false; reason: string };

export const LIST_DIRECTIONS: readonly AmDirection[] = ["send", "receive", "reply"];
export const LIST_TYPES: readonly AmListType[] = ["allow", "block"];

const PAGE = 100;

export interface AgentMailSourceDeps {
  http: Http;
  /** Downloads a signed URL: no AgentMail credentials go with it. */
  download: typeof fetch;
  log: Logger;
  /** Largest raw message taken; larger ones are skipped and counted (the API takes 25 MiB). */
  maxRawBytes: number;
}

export function createAgentMailSource({ http, download, log, maxRawBytes }: AgentMailSourceDeps) {
  /** Every page of a list: `key` names the array in each answer. */
  async function pages<T>(
    path: string,
    key: string,
    query: Record<string, string | number | boolean | undefined> = {},
  ): Promise<T[]> {
    const out: T[] = [];
    const seen = new Set<string>();
    let token: string | undefined;
    for (;;) {
      const { body } = await http.get<Record<string, unknown>>(path, {
        query: { limit: PAGE, ...query, page_token: token },
      });
      const items = body?.[key];
      if (!Array.isArray(items)) {
        throw new Error(`AgentMail: GET ${path} answered without \`${key}\``);
      }
      out.push(...(items as T[]));
      const next = body?.next_page_token;
      if (typeof next !== "string" || next === "") return out;
      if (seen.has(next)) throw new Error(`AgentMail: GET ${path} repeats its page token`);
      seen.add(next);
      token = next;
    }
  }

  const listPath = (scope: AmScope, direction: AmDirection, type: AmListType): string =>
    scope.kind === "org"
      ? route`/v0/lists/${direction}/${type}`
      : route`/v0/inboxes/${scope.inboxId}/lists/${direction}/${type}`;

  return {
    /** One cheap read that fails on a wrong key. */
    probe: async (): Promise<void> => {
      await http.get("/v0/inboxes", { query: { limit: 1 } });
    },
    listInboxes: () => pages<AmInbox>("/v0/inboxes", "inboxes", { ascending: true }),
    listDomains: () => pages<AmDomain>("/v0/domains", "domains", { ascending: true }),
    listWebhooks: () => pages<AmWebhook>("/v0/webhooks", "webhooks", { ascending: true }),
    listEntries: (scope: AmScope, direction: AmDirection, type: AmListType) =>
      pages<AmEntry>(listPath(scope, direction, type), "entries"),
    /** Oldest first, spam, blocked and trash left out (the API's default). */
    listThreads: (inboxId: string) =>
      pages<AmThreadItem>(route`/v0/inboxes/${inboxId}/threads`, "threads", { ascending: true }),
    /** Every message of a thread, oldest first. */
    threadMessages: async (threadId: string): Promise<AmMessageItem[]> => {
      const out: AmMessageItem[] = [];
      const seen = new Set<string>();
      let token: string | undefined;
      for (;;) {
        const { body } = await http.get<{ messages?: AmMessageItem[]; next_page_token?: string }>(
          route`/v0/threads/${threadId}`,
          { query: { limit: PAGE, page_token: token } },
        );
        out.push(...(body?.messages ?? []));
        const next = body?.next_page_token;
        if (typeof next !== "string" || next === "") break;
        if (seen.has(next)) throw new Error(`AgentMail: thread ${threadId} repeats its page token`);
        seen.add(next);
        token = next;
      }
      return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    },
    /** The message's RFC 5322 bytes, through the signed URL the API hands out. */
    rawMessage: async (inboxId: string, messageId: string, size: number): Promise<RawResult> => {
      if (size > maxRawBytes) return { ok: false, reason: `larger than ${maxRawBytes} bytes` };
      const { body } = await http.get<{ download_url?: string; size?: number }>(
        route`/v0/inboxes/${inboxId}/messages/${messageId}/raw`,
      );
      const url = body?.download_url;
      if (
        typeof url !== "string" ||
        !/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)[:/])/i.test(url)
      ) {
        return { ok: false, reason: "no download URL" };
      }
      const response = await download(url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) {
        log.debug(`raw ${messageId}: download answered ${response.status}`);
        return { ok: false, reason: `download answered ${response.status}` };
      }
      const raw = new Uint8Array(await response.arrayBuffer());
      return raw.length > maxRawBytes
        ? { ok: false, reason: `larger than ${maxRawBytes} bytes` }
        : { ok: true, raw };
    },
  };
}

export type AgentMailSource = ReturnType<typeof createAgentMailSource>;
