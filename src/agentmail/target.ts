import {
  ApiError,
  cursorGuard,
  type Http,
  nextCursor,
  pageItems,
  type RequestOptions,
  route,
} from "../http.js";
import type { DnsRecord } from "../model.js";
import { chunk } from "../utils.js";

/** POST /suppressions/batch/add takes at most this many addresses or domains. */
const BATCH_MAX = 1000;

/*
 * What the AgentMail migration writes to BillionSend: domains, inboxes, webhooks,
 * suppressions and historic messages. Every read is a cursor walk; every write
 * answers a result instead of throwing, so one refusal never stops the run.
 */

export interface TargetDomainRow {
  id: string;
  name: string;
  status: string;
  receiving: boolean;
  shared: boolean;
  records: DnsRecord[];
}

export interface TargetInboxRow {
  id: string;
  emailAddress: string;
}

export interface TargetWebhookRow {
  id: string;
  endpoint: string;
}

export type Written<T = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; status: number; name: string; message: string };

/**
 * A refusal the run records and moves past (a 4xx, or a write sent once that may
 * or may not have landed); anything else (auth, a 5xx that kept coming) propagates.
 */
const failed = (error: unknown): { ok: false; status: number; name: string; message: string } => {
  if (
    !(error instanceof ApiError) ||
    (!error.sentOnce && (error.status < 400 || error.status >= 500))
  ) {
    throw error;
  }
  const body = error.body as { message?: unknown } | null;
  return {
    ok: false,
    status: error.status,
    name: error.name,
    message: !error.sentOnce && typeof body?.message === "string" ? body.message : error.message,
  };
};

interface Page<T> {
  data: T[];
  has_more: boolean;
}

export interface InboxSafetyInput {
  accept_from?: "allowlist";
  allowlist?: string[];
}

export function createAgentMailTarget(http: Http) {
  async function walk<Row extends { id: string }, Out>(
    path: string,
    map: (row: Row) => Out,
  ): Promise<Out[]> {
    const out: Out[] = [];
    let after: string | undefined;
    const guard = cursorGuard(path);
    for (;;) {
      const { body } = await http.get<Page<Row>>(path, { query: { limit: 100, after } });
      const data = pageItems<Row>(path, body, after);
      guard(data, after);
      out.push(...data.map(map));
      if (body.has_more !== true || data.length === 0) return out;
      after = nextCursor(path, data, after);
    }
  }

  const write = async <T>(run: () => Promise<T>): Promise<Written<T>> => {
    try {
      return { ok: true, ...(await run()) };
    } catch (error) {
      return failed(error);
    }
  };

  const domainRow = (d: {
    id: string;
    name: string;
    status: string;
    shared?: boolean;
    capabilities?: { receiving?: string };
    records?: DnsRecord[];
  }): TargetDomainRow => ({
    id: d.id,
    name: d.name.toLowerCase(),
    status: d.status,
    receiving: d.capabilities?.receiving === "enabled",
    shared: d.shared === true,
    records: d.records ?? [],
  });

  return {
    domains: () => walk<Parameters<typeof domainRow>[0], TargetDomainRow>("/domains", domainRow),
    inboxes: () =>
      walk<{ id: string; email_address: string }, TargetInboxRow>("/inboxes", (i) => ({
        id: i.id,
        emailAddress: i.email_address.toLowerCase(),
      })),
    webhooks: () =>
      walk<{ id: string; endpoint: string }, TargetWebhookRow>("/webhooks", (w) => ({
        id: w.id,
        endpoint: w.endpoint,
      })),

    createDomain: (name: string) =>
      write(async () => {
        const { body } = await http.post<Parameters<typeof domainRow>[0]>("/domains", { name });
        return { domain: domainRow(body) };
      }),
    /** Receiving needs a verified domain; the API refuses it with a 422 until DNS is in. */
    enableReceiving: (domainId: string) =>
      write(async () => {
        const { body } = await http.patch<Parameters<typeof domainRow>[0]>(
          route`/domains/${domainId}`,
          { capabilities: { receiving: "enabled" } },
        );
        return { domain: domainRow(body) };
      }),

    /** An inbox on one of the team's verified domains (the address kept) or on the shared inbox domain (`username`). */
    createInbox: (input: {
      address: string | null;
      username: string;
      fromName: string | null;
      safety: InboxSafetyInput | null;
    }) =>
      write(async () => {
        const { body } = await http.post<{ id: string; email_address: string }>("/inboxes", {
          ...(input.address === null
            ? { username: input.username }
            : { email_address: input.address }),
          ...(input.fromName ? { from_name: input.fromName } : {}),
          ...(input.safety ? { safety: input.safety } : {}),
        });
        return { id: body.id, emailAddress: body.email_address.toLowerCase() };
      }),

    createWebhook: (input: {
      endpoint: string;
      events: string[];
      inboxIds: string[] | null;
      signingSecret: string | null;
    }) =>
      write(async () => {
        const { body } = await http.post<{ id: string; signing_secret: string }>("/webhooks", {
          endpoint: input.endpoint,
          events: input.events,
          ...(input.inboxIds ? { inbox_ids: input.inboxIds } : {}),
          ...(input.signingSecret ? { signing_secret: input.signingSecret } : {}),
        });
        return { id: body.id, signingSecret: body.signing_secret };
      }),
    disableWebhook: (id: string) =>
      write(async () => {
        await http.patch(route`/webhooks/${id}`, { status: "disabled" });
        return {};
      }),

    addSuppressions: (input: { emails: string[]; domains: string[] }) =>
      write(async () => {
        let count = 0;
        const send = async (body: { emails?: string[]; domains?: string[] }) => {
          const { body: answer } = await http.post<{ data: { id: string }[] }>(
            "/suppressions/batch/add",
            { ...body, origin: "manual", note: "Imported from the AgentMail send block list" },
          );
          count += answer.data.length;
        };
        for (const emails of chunk(input.emails, BATCH_MAX)) await send({ emails });
        for (const domains of chunk(input.domains, BATCH_MAX)) await send({ domains });
        return { count };
      }),

    /** One message into an inbox; `duplicate` when the inbox already held the same bytes. */
    importMessage: (input: {
      inboxId: string;
      raw: Uint8Array;
      receivedAt: string;
      threadKey: string;
      read: boolean;
    }) =>
      write(async () => {
        const options: RequestOptions = {
          query: {
            received_at: input.receivedAt,
            thread_key: input.threadKey,
            read: input.read,
          },
          headers: { "content-type": "message/rfc822" },
          // Bytes the server answers `duplicate` to: sending them again changes nothing.
          idempotent: true,
        };
        const { body } = await http.post<{ id: string; status: "imported" | "duplicate" }>(
          route`/inboxes/${input.inboxId}/messages/import`,
          input.raw,
          options,
        );
        return { id: body.id, status: body.status };
      }),
  };
}

export type AgentMailTarget = ReturnType<typeof createAgentMailTarget>;
