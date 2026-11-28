import type { AmEntry, AmInbox, AmWebhook } from "./source.js";

/*
 * How an AgentMail account maps onto BillionSend. Pure functions, no I/O: the
 * run module reads, these decide, the target module writes.
 */

/** The address in `Name <local@domain>` or a bare one, lowercase; "" when there is none. */
export function bareAddress(value: string): string {
  const angled = /<([^<>\s]+)>/.exec(value);
  return (angled?.[1] ?? value).trim().toLowerCase();
}

export function splitAddress(email: string): { local: string; domain: string } | null {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  return { local: email.slice(0, at).toLowerCase(), domain: email.slice(at + 1).toLowerCase() };
}

/** Where an AgentMail inbox lands: its own domain (kept) or BillionSend's shared inbox domain (no DNS, a new address). */
export type Placement =
  | { kind: "custom"; domain: string; local: string }
  | { kind: "shared"; local: string };

/**
 * An inbox on a domain the account added keeps its address; one on any other
 * (AgentMail's own agentmail.to above all) cannot move its address, so it gets
 * the same name on the shared inbox domain.
 */
export function placeInbox(email: string, customDomains: ReadonlySet<string>): Placement | null {
  const parts = splitAddress(email);
  if (!parts) return null;
  return customDomains.has(parts.domain)
    ? { kind: "custom", domain: parts.domain, local: parts.local }
    : { kind: "shared", local: parts.local };
}

/** A message the inbox sent: its From is the inbox's own address. Imported history is received mail only. */
export const isOutgoing = (from: string, inboxEmail: string): boolean =>
  bareAddress(from) === inboxEmail.toLowerCase();

/** `unread` is the label AgentMail's docs use for read state: a message without it is read. */
export const isRead = (labels: readonly string[]): boolean => !labels.includes("unread");

/** AgentMail event types and the BillionSend webhook events that carry the same news; the rest have no equivalent. */
const EVENT_MAP: Readonly<Record<string, string>> = {
  "message.received": "email.received",
  "message.sent": "email.sent",
  "message.delivered": "email.delivered",
  "message.bounced": "email.bounced",
  "message.complained": "email.complained",
  "message.rejected": "email.failed",
  "message.opened": "email.opened",
  "domain.verified": "domain.updated",
};

/** Every AgentMail event type the map knows, for a webhook that named none (all events). */
const ALL_MAPPED = [...new Set(Object.values(EVENT_MAP))];

export function mapWebhookEvents(types: readonly string[] | undefined): {
  events: string[];
  dropped: string[];
} {
  if (types === undefined || types.length === 0) return { events: ALL_MAPPED, dropped: [] };
  const events: string[] = [];
  const dropped: string[] = [];
  for (const type of types) {
    const mapped = EVENT_MAP[type];
    if (mapped === undefined) dropped.push(type);
    else if (!events.includes(mapped)) events.push(mapped);
  }
  return { events, dropped };
}

/** `whsec_` plus base64 of 24 to 64 bytes: the secret format BillionSend takes in place of minting one. */
export function carriesSecret(secret: string): boolean {
  const m = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!m?.[1]) return false;
  const bytes = Buffer.from(m[1], "base64").length;
  return bytes >= 24 && bytes <= 64;
}

/**
 * A webhook's target filter: the inboxes it named plus every inbox of the pods it
 * named (as of now), as BillionSend inbox ids; null = every inbox. `missing` are
 * source inboxes with no BillionSend inbox yet.
 */
export function webhookInboxFilter(
  hook: Pick<AmWebhook, "inbox_ids" | "pod_ids">,
  inboxes: readonly Pick<AmInbox, "inbox_id" | "pod_id">[],
  idOf: ReadonlyMap<string, string>,
): { ids: string[] | null; missing: string[] } {
  const named = new Set((hook.inbox_ids ?? []).map((i) => i.toLowerCase()));
  const pods = new Set(hook.pod_ids ?? []);
  if (named.size === 0 && pods.size === 0) return { ids: null, missing: [] };
  for (const inbox of inboxes) {
    if (inbox.pod_id !== undefined && pods.has(inbox.pod_id))
      named.add(inbox.inbox_id.toLowerCase());
  }
  const ids: string[] = [];
  const missing: string[] = [];
  for (const inbox of named) {
    const id = idOf.get(inbox);
    if (id) ids.push(id);
    else missing.push(inbox);
  }
  return { ids, missing };
}

/** One AgentMail list entry as BillionSend's inbox allowlist writes it. */
export const allowlistEntry = (e: AmEntry): string =>
  e.entry_type === "domain" ? `*@${e.entry.toLowerCase()}` : e.entry.toLowerCase();

/**
 * The entries of one list (one direction and type) that apply to an inbox: its
 * own when it has any, else the organization's. Each list overrides on its own: an
 * inbox with a reply block list still takes the organization's receive allow list.
 */
export function effectiveEntries(
  inbox: readonly AmEntry[],
  org: readonly AmEntry[],
  direction: AmEntry["direction"],
  type: AmEntry["list_type"],
): AmEntry[] {
  const of = (entries: readonly AmEntry[]) =>
    entries.filter(
      (e) => e.direction === direction && e.list_type === type && e.read_only !== true,
    );
  const own = of(inbox);
  return own.length > 0 ? own : of(org);
}

export interface SuppressionPlan {
  emails: string[];
  domains: string[];
}

/** Organization-wide "never send to" entries: BillionSend's manual suppressions, which are team-wide too. */
export function suppressionsFrom(orgSendBlock: readonly AmEntry[]): SuppressionPlan {
  const emails = new Set<string>();
  const domains = new Set<string>();
  for (const e of orgSendBlock) {
    if (e.read_only === true) continue;
    (e.entry_type === "domain" ? domains : emails).add(e.entry.toLowerCase());
  }
  return { emails: [...emails], domains: [...domains] };
}

/** The label of a list for the report: "receive allow". */
export const listName = (e: Pick<AmEntry, "direction" | "list_type">): string =>
  `${e.direction} ${e.list_type}`;
