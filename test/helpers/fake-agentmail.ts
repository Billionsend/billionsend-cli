import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/*
 * An AgentMail account served over HTTP in the response formats of its API
 * reference (https://docs.agentmail.to/api-reference, read 2026-11-28): lists
 * answer `{ count, <key>, limit, next_page_token }`, a thread answers its
 * messages newest page first, a raw message answers a signed download URL.
 * Only GETs are accepted; anything else is recorded as a write the tool must
 * never make.
 */

export interface FakeMessage {
  id: string;
  thread: string;
  from: string;
  to: string;
  subject: string;
  timestamp: string;
  labels: string[];
  /** The raw RFC 5322 text served by the download URL. */
  raw: string;
  /** The size the API reports; defaults to the raw text's length. */
  size?: number;
  /** How the raw download goes wrong: no URL in the answer, a 404 at the URL, or more bytes than the size said. */
  download?: "no-url" | "missing" | "oversize";
}

export interface FakeEntry {
  direction: "send" | "receive" | "reply";
  list_type: "allow" | "block";
  entry: string;
  entry_type: "email" | "domain";
  read_only?: boolean;
}

export interface FakeAccount {
  inboxes: {
    pod_id?: string;
    inbox_id: string;
    email: string;
    display_name?: string;
    status?: "active" | "deactivated";
    signature?: { text: string };
    created_at: string;
  }[];
  domains: { domain_id: string; domain: string; created_at: string }[];
  /** Organization lists, and per inbox (by inbox_id). */
  lists: { org: FakeEntry[]; inbox: Record<string, FakeEntry[]> };
  webhooks: {
    webhook_id: string;
    url: string;
    secret: string;
    enabled: boolean;
    event_types?: string[];
    inbox_ids?: string[];
    pod_ids?: string[];
    created_at: string;
  }[];
  /** Per inbox: its messages (a thread is the set sharing `thread`). */
  messages: Record<string, FakeMessage[]>;
}

export interface FakeAgentMail {
  url: string;
  token: string;
  /** Requests as they arrived. */
  requests: { method: string; path: string; authorization: string | undefined }[];
  /** Any non-GET request: must stay empty. */
  writes: string[];
  /** Authorization headers that reached the download URL: must stay empty. */
  downloadAuth: (string | undefined)[];
  account: FakeAccount;
  close(): Promise<void>;
}

/** More than the 25 MiB the migration takes: a download that outgrows the size the API reported. */
const OVERSIZE_BYTES = 25 * 1024 * 1024 + 1;

const iso = (daysAgo: number): string => new Date(Date.now() - daysAgo * 86_400_000).toISOString();

export function rawMessage(p: {
  id: string;
  from: string;
  to: string;
  subject: string;
  daysAgo: number;
  inReplyTo?: string;
  body?: string;
}): string {
  return [
    `From: ${p.from}`,
    `To: ${p.to}`,
    `Subject: ${p.subject}`,
    `Message-ID: <${p.id}@sender.example>`,
    ...(p.inReplyTo ? [`In-Reply-To: <${p.inReplyTo}@sender.example>`] : []),
    `Date: ${new Date(Date.now() - p.daysAgo * 86_400_000).toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    p.body ?? `Body of ${p.subject}`,
    "",
  ].join("\r\n");
}

/** A small account that touches every resource the migration maps. */
export function account(): FakeAccount {
  const msg = (
    id: string,
    thread: string,
    inbox: string,
    from: string,
    subject: string,
    daysAgo: number,
    labels: string[],
    extra: Partial<FakeMessage> = {},
  ): FakeMessage => ({
    id,
    thread,
    from,
    to: inbox,
    subject,
    timestamp: iso(daysAgo),
    labels,
    raw: rawMessage({ id, from, to: inbox, subject, daysAgo }),
    ...extra,
  });
  return {
    inboxes: [
      {
        inbox_id: "support@acme.test",
        email: "support@acme.test",
        display_name: "Acme Support",
        signature: { text: "-- Acme" },
        created_at: iso(300),
      },
      { inbox_id: "agent1@agentmail.to", email: "agent1@agentmail.to", created_at: iso(200) },
      {
        inbox_id: "retired@agentmail.to",
        email: "retired@agentmail.to",
        status: "deactivated",
        created_at: iso(100),
      },
    ],
    domains: [{ domain_id: "dom_1", domain: "acme.test", created_at: iso(310) }],
    lists: {
      org: [
        {
          direction: "receive",
          list_type: "allow",
          entry: "partner.example",
          entry_type: "domain",
        },
        {
          direction: "receive",
          list_type: "allow",
          entry: "vip@friend.example",
          entry_type: "email",
        },
        {
          direction: "send",
          list_type: "block",
          entry: "nope@blocked.example",
          entry_type: "email",
        },
        { direction: "send", list_type: "block", entry: "blocked.example", entry_type: "domain" },
        {
          direction: "receive",
          list_type: "block",
          entry: "evil@spam.example",
          entry_type: "email",
        },
      ],
      inbox: {
        "agent1@agentmail.to": [
          { direction: "reply", list_type: "block", entry: "loud@x.example", entry_type: "email" },
        ],
      },
    },
    webhooks: [
      {
        webhook_id: "wh_1",
        url: "https://hooks.acme.test/inbound",
        secret: `whsec_${Buffer.alloc(32, 7).toString("base64")}`,
        enabled: true,
        event_types: ["message.received", "message.opened", "calendar.event.created"],
        inbox_ids: ["support@acme.test"],
        created_at: iso(250),
      },
      {
        webhook_id: "wh_2",
        url: "https://hooks.acme.test/all",
        secret: "not-a-whsec-secret",
        enabled: false,
        created_at: iso(240),
      },
      {
        webhook_id: "wh_3",
        url: "https://hooks.acme.test/calendar-only",
        secret: "x",
        enabled: true,
        event_types: ["calendar.event.created"],
        created_at: iso(230),
      },
    ],
    messages: {
      "support@acme.test": [
        msg(
          "m1",
          "t1",
          "support@acme.test",
          "Ann <ann@customer.example>",
          "Where is my order",
          20,
          ["received"],
        ),
        msg(
          "m2",
          "t1",
          "support@acme.test",
          "Acme Support <support@acme.test>",
          "Re: Where is my order",
          19,
          ["sent"],
        ),
        msg(
          "m3",
          "t1",
          "support@acme.test",
          "Ann <ann@customer.example>",
          "Re: Where is my order",
          18,
          ["received", "unread"],
        ),
        msg("m4", "t2", "support@acme.test", "Bob <bob@customer.example>", "Invoice question", 5, [
          "received",
          "unread",
        ]),
        msg("m5", "t3", "support@acme.test", "Old <old@customer.example>", "Ancient history", 400, [
          "received",
        ]),
        msg(
          "m6",
          "t4",
          "support@acme.test",
          "Big <big@customer.example>",
          "Huge attachment",
          3,
          ["received"],
          {
            size: 30 * 1024 * 1024,
          },
        ),
      ],
      "agent1@agentmail.to": [
        msg(
          "m7",
          "t5",
          "agent1@agentmail.to",
          "Bot <bot@service.example>",
          "Your code is 123456",
          2,
          ["received", "unread"],
        ),
        msg(
          "m8",
          "t5",
          "agent1@agentmail.to",
          "Bot <bot@service.example>",
          "Your code is 654321",
          1,
          ["received"],
        ),
      ],
      "retired@agentmail.to": [
        msg("m9", "t6", "retired@agentmail.to", "Z <z@x.example>", "Never imported", 9, [
          "received",
        ]),
      ],
    },
  };
}

export async function startFakeAgentMail(
  data: FakeAccount = account(),
  options: {
    pageSize?: number;
    /** Answers a request itself (after the key is checked) instead of the account: for the answers a healthy API never gives. */
    override?: (path: string) => { status: number; body: unknown } | undefined;
  } = {},
): Promise<FakeAgentMail> {
  const token = `am_${Math.random().toString(36).slice(2)}`;
  const requests: FakeAgentMail["requests"] = [];
  const writes: string[] = [];
  const downloadAuth: (string | undefined)[] = [];
  let origin = "";

  /** Offset pages of `limit` items (or the fake's own page size), the token the next offset. */
  const page = <T>(items: T[], url: URL, key: string): Record<string, unknown> => {
    const size = Math.min(options.pageSize ?? 100, Number(url.searchParams.get("limit") ?? 100));
    const start = Number(url.searchParams.get("page_token") ?? 0);
    const slice = items.slice(start, start + size);
    const next = start + size < items.length ? String(start + size) : undefined;
    return {
      count: slice.length,
      [key]: slice,
      limit: size,
      ...(next ? { next_page_token: next } : {}),
    };
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://agentmail.test");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname.startsWith("/download/")) {
      downloadAuth.push(req.headers.authorization);
      const message = Object.values(data.messages)
        .flat()
        .find((m) => m.id === url.pathname.slice("/download/".length));
      if (message?.download === "missing") {
        res.writeHead(404, { "content-type": "message/rfc822" });
        res.end("");
        return;
      }
      res.writeHead(message ? 200 : 404, { "content-type": "message/rfc822" });
      res.end(
        message?.download === "oversize" ? Buffer.alloc(OVERSIZE_BYTES) : (message?.raw ?? ""),
      );
      return;
    }
    requests.push({
      method: req.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      authorization: req.headers.authorization,
    });
    if (req.method !== "GET") {
      writes.push(`${req.method} ${url.pathname}`);
      return send(405, { name: "MethodNotAllowed", message: "read only in this test" });
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      return send(403, { name: "AuthenticationError", message: "Invalid API key" });
    }
    const path = url.pathname;
    const overridden = options.override?.(`${path}${url.search}`);
    if (overridden) return send(overridden.status, overridden.body);
    const sorted = <T extends { created_at: string }>(rows: T[]) =>
      [...rows].sort((a, b) => a.created_at.localeCompare(b.created_at));
    if (path === "/v0/inboxes") return send(200, page(sorted(data.inboxes), url, "inboxes"));
    if (path === "/v0/domains") return send(200, page(sorted(data.domains), url, "domains"));
    if (path === "/v0/webhooks") return send(200, page(sorted(data.webhooks), url, "webhooks"));
    let m = /^\/v0\/lists\/(send|receive|reply)\/(allow|block)$/.exec(path);
    if (m) {
      const rows = data.lists.org.filter((e) => e.direction === m?.[1] && e.list_type === m?.[2]);
      return send(200, page(rows, url, "entries"));
    }
    m = /^\/v0\/inboxes\/([^/]+)\/lists\/(send|receive|reply)\/(allow|block)$/.exec(path);
    if (m) {
      const inbox = decodeURIComponent(m[1] ?? "");
      const rows = (data.lists.inbox[inbox] ?? []).filter(
        (e) => e.direction === m?.[2] && e.list_type === m?.[3],
      );
      return send(200, page(rows, url, "entries"));
    }
    m = /^\/v0\/inboxes\/([^/]+)\/threads$/.exec(path);
    if (m) {
      const inbox = decodeURIComponent(m[1] ?? "");
      const byThread = new Map<string, FakeMessage[]>();
      for (const msg of data.messages[inbox] ?? []) {
        byThread.set(msg.thread, [...(byThread.get(msg.thread) ?? []), msg]);
      }
      const threads = [...byThread.entries()].map(([id, msgs]) => ({
        inbox_id: inbox,
        thread_id: id,
        labels: [],
        timestamp: msgs
          .map((x) => x.timestamp)
          .sort()
          .at(-1),
        message_count: msgs.length,
        subject: msgs[0]?.subject,
        size: 1,
        created_at: msgs.map((x) => x.timestamp).sort()[0] ?? "",
      }));
      return send(200, page(sorted(threads), url, "threads"));
    }
    m = /^\/v0\/threads\/([^/]+)$/.exec(path);
    if (m) {
      const id = decodeURIComponent(m[1] ?? "");
      const all = Object.entries(data.messages).flatMap(([inbox, msgs]) =>
        msgs.filter((x) => x.thread === id).map((x) => ({ inbox, x })),
      );
      if (all.length === 0)
        return send(404, { name: "NotFoundError", message: "Thread not found" });
      // Newest page first, each page oldest to newest, as the reference describes.
      const newestFirst = all
        .map(({ inbox, x }) => ({
          inbox_id: inbox,
          thread_id: id,
          message_id: x.id,
          labels: x.labels,
          timestamp: x.timestamp,
          from: x.from,
          to: [x.to],
          size: x.size ?? x.raw.length,
          subject: x.subject,
          created_at: x.timestamp,
          updated_at: x.timestamp,
        }))
        .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      const size = Math.min(options.pageSize ?? 100, Number(url.searchParams.get("limit") ?? 100));
      const start = Number(url.searchParams.get("page_token") ?? 0);
      const slice = newestFirst.slice(start, start + size).reverse();
      const next = start + size < newestFirst.length ? String(start + size) : undefined;
      return send(200, {
        thread_id: id,
        message_count: all.length,
        count: slice.length,
        messages: slice,
        ...(next ? { next_page_token: next } : {}),
      });
    }
    m = /^\/v0\/inboxes\/([^/]+)\/messages\/([^/]+)\/raw$/.exec(path);
    if (m) {
      const message = Object.values(data.messages)
        .flat()
        .find((x) => x.id === decodeURIComponent(m?.[2] ?? ""));
      if (!message) return send(404, { name: "NotFoundError", message: "Message not found" });
      return send(200, {
        message_id: message.id,
        size: message.raw.length,
        ...(message.download === "no-url"
          ? {}
          : { download_url: `${origin}/download/${message.id}` }),
        expires_at: iso(-1),
      });
    }
    return send(404, { name: "NotFoundError", message: `No route ${path}` });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: origin,
    token,
    requests,
    writes,
    downloadAuth,
    account: data,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
