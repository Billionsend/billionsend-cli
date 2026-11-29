import { sourceKeyEnv } from "../config.js";
import type { Context } from "../context.js";
import { AuthError, createHttp } from "../http.js";
import { USER_AGENT } from "../meta.js";
import { ensureGitignored, migratePaths, readJson, writePrivateJson } from "../paths.js";
import { connectTarget, resolveKey } from "../session.js";
import { heading, SYM } from "../theme.js";
import { confirmPrompt } from "../tty-ui.js";
import { formatNumber, pluralize } from "../utils.js";
import {
  allowlistEntry,
  carriesSecret,
  effectiveEntries,
  isOutgoing,
  isRead,
  listName,
  mapWebhookEvents,
  placeInbox,
  suppressionsFrom,
  webhookInboxFilter,
} from "./map.js";
import { newOutcome, type Outcome, renderSummary, writeReport } from "./report.js";
import { AGENTMAIL_RESOURCES, type AgentMailResource } from "./resources.js";
import {
  type AgentMailSource,
  type AmDomain,
  type AmEntry,
  type AmInbox,
  type AmScope,
  type AmThreadItem,
  type AmWebhook,
  agentmailBaseUrl,
  createAgentMailSource,
  LIST_DIRECTIONS,
  LIST_TYPES,
} from "./source.js";
import {
  type AgentMailTarget,
  createAgentMailTarget,
  type TargetDomainRow,
  type TargetInboxRow,
  type TargetWebhookRow,
} from "./target.js";

/** The API takes a message of 25 MiB at most: larger ones are listed, not sent. */
export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

/**
 * Where a run stopped: the message ids already imported (or finally skipped) per
 * AgentMail thread, so a repeat run reads only what is new. BillionSend itself
 * answers `duplicate` to bytes it holds, so a lost file costs time, not mail.
 */
interface AgentMailState {
  version: 1;
  target: string;
  threads: Record<string, string[]>;
}

const stateFile = (cwd: string): string => `${migratePaths(cwd).dir}/agentmail-state.json`;

function loadState(cwd: string, target: string): AgentMailState {
  const saved = readJson<AgentMailState>(stateFile(cwd));
  return saved !== null && saved.target === target ? saved : { version: 1, target, threads: {} };
}

/** Everything the run reads before it decides: AgentMail's side, and what BillionSend already has. */
interface Snapshot {
  amDomains: AmDomain[];
  amInboxes: AmInbox[];
  orgEntries: AmEntry[];
  inboxEntries: Map<string, AmEntry[]>;
  amWebhooks: AmWebhook[];
  threads: Map<string, AmThreadItem[]>;
  tDomains: TargetDomainRow[];
  tInboxes: TargetInboxRow[];
  tWebhooks: TargetWebhookRow[];
}

interface Sides {
  source: AgentMailSource;
  target: AgentMailTarget;
  baseUrl: string;
}

async function connect(ctx: Context): Promise<Sides> {
  const { config, out, log } = ctx;
  const baseUrl = agentmailBaseUrl(ctx.env);
  if (new URL(baseUrl).host === new URL(config.toUrl).host) {
    throw new Error(
      `The AgentMail API URL ${baseUrl} is the BillionSend host; the AgentMail key would be sent there.`,
    );
  }
  const token = await resolveKey(ctx, config.fromKey, {
    label: "AgentMail API key",
    envName: sourceKeyEnv("agentmail"),
    flag: "--from-key",
  });
  const http = createHttp({
    baseUrl,
    token,
    userAgent: USER_AGENT,
    rps: config.rps,
    log,
    name: "AgentMail",
    readOnly: true,
    fetch: ctx.fetch,
  });
  const source = createAgentMailSource({
    http,
    // A signed download URL: it carries its own authorisation, ours is never sent along.
    download: ctx.fetch,
    log,
    maxRawBytes: MAX_MESSAGE_BYTES,
  });
  try {
    await source.probe();
  } catch (error) {
    if (error instanceof AuthError) {
      throw new Error(
        `AgentMail rejected the API key (${error.status}). Check ${sourceKeyEnv("agentmail")}.`,
      );
    }
    throw error;
  }
  out.write(`${SYM.ok} AgentMail · connected\n`);
  const session = await connectTarget(ctx);
  return { source, target: createAgentMailTarget(session.http), baseUrl: session.baseUrl };
}

async function readSnapshot(
  { source, target }: Sides,
  selected: ReadonlySet<AgentMailResource>,
): Promise<Snapshot> {
  const needInboxes =
    selected.has("inboxes") || selected.has("messages") || selected.has("webhooks");
  const amDomains =
    selected.has("domains") || selected.has("inboxes") ? await source.listDomains() : [];
  const amInboxes = needInboxes ? await source.listInboxes() : [];
  const readLists = async (scope: AmScope): Promise<AmEntry[]> => {
    const all: AmEntry[] = [];
    for (const direction of LIST_DIRECTIONS) {
      for (const type of LIST_TYPES)
        all.push(...(await source.listEntries(scope, direction, type)));
    }
    return all;
  };
  const inboxEntries = new Map<string, AmEntry[]>();
  let orgEntries: AmEntry[] = [];
  if (selected.has("lists")) {
    orgEntries = await readLists({ kind: "org" });
    for (const inbox of amInboxes) {
      inboxEntries.set(inbox.inbox_id, await readLists({ kind: "inbox", inboxId: inbox.inbox_id }));
    }
  }
  const amWebhooks = selected.has("webhooks") ? await source.listWebhooks() : [];
  const threads = new Map<string, AmThreadItem[]>();
  if (selected.has("messages")) {
    for (const inbox of amInboxes) {
      if (inbox.status !== "deactivated") {
        threads.set(inbox.inbox_id, await source.listThreads(inbox.inbox_id));
      }
    }
  }
  const [tDomains, tInboxes, tWebhooks] = await Promise.all([
    target.domains(),
    target.inboxes(),
    target.webhooks(),
  ]);
  return {
    amDomains,
    amInboxes,
    orgEntries,
    inboxEntries,
    amWebhooks,
    threads,
    tDomains,
    tInboxes,
    tWebhooks,
  };
}

/**
 * Decides every item and, when `apply`, writes it. Without `apply` nothing is
 * written and the outcome says what a run would do ("planned").
 */
async function execute(
  ctx: Context,
  sides: Sides,
  snap: Snapshot,
  selected: ReadonlySet<AgentMailResource>,
  apply: boolean,
): Promise<Outcome> {
  const { source, target } = sides;
  const outcome = newOutcome(sides.baseUrl);
  const customDomains = new Set(snap.amDomains.map((d) => d.domain.toLowerCase()));
  const domainByName = new Map<string, TargetDomainRow>(snap.tDomains.map((d) => [d.name, d]));
  const sharedDomain = snap.tDomains.find((d) => d.shared)?.name ?? null;
  const inboxByAddress = new Map(snap.tInboxes.map((i) => [i.emailAddress, i.id]));
  const webhookByEndpoint = new Set(snap.tWebhooks.map((w) => w.endpoint));

  // --- domains -------------------------------------------------------------------------------
  if (selected.has("domains")) {
    for (const d of snap.amDomains) {
      const name = d.domain.toLowerCase();
      const there = domainByName.get(name);
      if (there) {
        outcome.domains.push({ name, status: "exists", records: there.records });
      } else if (!apply) {
        outcome.domains.push({ name, status: "planned", records: [] });
      } else {
        const made = await target.createDomain(name);
        if (made.ok) {
          domainByName.set(name, made.domain);
          outcome.domains.push({ name, status: "created", records: made.domain.records });
        } else {
          outcome.domains.push({ name, status: "failed", records: [], detail: made.message });
          outcome.failures.push({ resource: "domains", key: name, message: made.message });
        }
      }
    }
  }

  // --- inboxes, with their receive allow lists -------------------------------------------------
  const targetIdOf = new Map<string, string>(); // AgentMail inbox id (lowercase) → BillionSend inbox id
  const moving: AmInbox[] = [];
  for (const inbox of snap.amInboxes) {
    const key = inbox.inbox_id.toLowerCase();
    const address = inbox.email.toLowerCase();
    const place = placeInbox(address, customDomains);
    if (!place) {
      outcome.inboxes.push({
        source: address,
        target: null,
        status: "failed",
        detail: "not an address",
      });
      outcome.failures.push({ resource: "inboxes", key: address, message: "not an address" });
      continue;
    }
    if (inbox.status === "deactivated") {
      outcome.inboxes.push({
        source: address,
        target: null,
        status: "skipped",
        detail: "deactivated in AgentMail",
      });
      outcome.manual.push({
        title: `Inbox ${address} is deactivated in AgentMail`,
        detail:
          "It was not created: BillionSend has no stop-receiving-but-keep state for an inbox. Create it by hand when it should live again.",
      });
      continue;
    }
    if (inbox.signature) {
      outcome.manual.push({
        title: `Inbox ${address} has a signature`,
        detail: "Signatures are not migrated; add it to the messages your code sends.",
      });
    }
    // Where it lands: an inbox that exists already, else one to create.
    const wanted =
      place.kind === "custom"
        ? `${place.local}@${place.domain}`
        : sharedDomain === null
          ? null
          : `${place.local}@${sharedDomain}`;
    const existing = wanted === null ? undefined : inboxByAddress.get(wanted);
    if (existing) {
      targetIdOf.set(key, existing);
      outcome.inboxes.push({ source: address, target: wanted, status: "exists" });
      moving.push(inbox);
      continue;
    }
    if (!selected.has("inboxes")) {
      outcome.inboxes.push({
        source: address,
        target: wanted,
        status: "skipped",
        detail: "inboxes not selected",
      });
      continue;
    }
    if (place.kind === "custom") {
      const domain = domainByName.get(place.domain);
      if (domain?.status !== "verified") {
        outcome.inboxes.push({
          source: address,
          target: wanted,
          status: "pending",
          detail: domain
            ? `${place.domain} is not verified yet: publish its DNS records, then run again`
            : `${place.domain} is not added to BillionSend yet`,
        });
        continue;
      }
      if (!domain.receiving && apply) {
        const enabled = await target.enableReceiving(domain.id);
        if (enabled.ok) domainByName.set(place.domain, enabled.domain);
      }
    }
    const receiveAllow = effectiveEntries(
      snap.inboxEntries.get(inbox.inbox_id) ?? [],
      snap.orgEntries,
      "receive",
      "allow",
    );
    const safety =
      receiveAllow.length > 0
        ? {
            accept_from: "allowlist" as const,
            allowlist: [...new Set(receiveAllow.map(allowlistEntry))],
          }
        : null;
    if (!apply) {
      outcome.inboxes.push({ source: address, target: wanted, status: "planned" });
      moving.push(inbox);
      continue;
    }
    const made = await target.createInbox({
      address: place.kind === "custom" ? `${place.local}@${place.domain}` : null,
      username: place.local,
      fromName: inbox.display_name ?? null,
      safety,
    });
    if (made.ok) {
      targetIdOf.set(key, made.id);
      inboxByAddress.set(made.emailAddress, made.id);
      outcome.inboxes.push({ source: address, target: made.emailAddress, status: "created" });
      moving.push(inbox);
    } else {
      outcome.inboxes.push({
        source: address,
        target: wanted,
        status: "failed",
        detail: made.message,
      });
      outcome.failures.push({ resource: "inboxes", key: address, message: made.message });
    }
  }

  // --- lists ---------------------------------------------------------------------------------
  if (selected.has("lists")) {
    const sendBlock = suppressionsFrom(
      snap.orgEntries.filter((e) => e.direction === "send" && e.list_type === "block"),
    );
    if (sendBlock.emails.length + sendBlock.domains.length > 0) {
      const base = { emails: sendBlock.emails.length, domains: sendBlock.domains.length };
      if (!apply) {
        outcome.suppressions = { ...base, status: "planned" };
      } else {
        const added = await target.addSuppressions(sendBlock);
        outcome.suppressions = added.ok
          ? { ...base, status: "created" }
          : { ...base, status: "failed", detail: added.message };
        if (!added.ok) {
          outcome.failures.push({ resource: "lists", key: "send block", message: added.message });
        }
      }
    }
    // What has no BillionSend counterpart is listed, entries and all, for a person to decide.
    const unmapped = new Map<string, string[]>();
    const keep = (scope: string, e: AmEntry) => {
      const name = `${scope}: ${listName(e)}`;
      unmapped.set(name, [...(unmapped.get(name) ?? []), e.entry]);
    };
    for (const e of snap.orgEntries) {
      const mapped =
        (e.list_type === "block" && e.direction === "send") ||
        (e.list_type === "allow" && e.direction === "receive");
      if (!mapped && e.read_only !== true) keep("organization", e);
    }
    for (const [inboxId, entries] of snap.inboxEntries) {
      for (const e of entries) {
        const mapped =
          e.list_type === "allow" &&
          e.direction === "receive" &&
          targetIdOf.has(inboxId.toLowerCase());
        if (!mapped && e.read_only !== true) keep(inboxId, e);
      }
    }
    for (const [title, entries] of unmapped) {
      outcome.manual.push({
        title: `${title} list, ${pluralize(entries.length, "entry", "entries")}, not migrated`,
        detail: `BillionSend has no equivalent. Entries: ${entries.slice(0, 50).join(", ")}${entries.length > 50 ? ", …" : ""}`,
      });
    }
    if (snap.orgEntries.some((e) => e.direction === "receive" && e.list_type === "allow")) {
      outcome.manual.push({
        title: "Receive allow lists became inbox allowlists",
        detail:
          "Mail from a sender that is not on the list is held for review in BillionSend, not dropped. Inboxes that existed before this run keep the safety rules they had.",
      });
    }
  }

  // --- webhooks ------------------------------------------------------------------------------
  if (selected.has("webhooks")) {
    for (const hook of snap.amWebhooks) {
      const { events, dropped } = mapWebhookEvents(hook.event_types);
      if (events.length === 0) {
        outcome.webhooks.push({
          endpoint: hook.url,
          status: "skipped",
          events,
          dropped,
          detail: "no BillionSend event matches",
        });
        continue;
      }
      if (webhookByEndpoint.has(hook.url)) {
        outcome.webhooks.push({ endpoint: hook.url, status: "exists", events, dropped });
        continue;
      }
      const filter = webhookInboxFilter(hook, snap.amInboxes, targetIdOf);
      if (filter.ids !== null && filter.ids.length === 0) {
        outcome.webhooks.push({
          endpoint: hook.url,
          status: "pending",
          events,
          dropped,
          detail: "its inboxes are not on BillionSend yet",
        });
        continue;
      }
      if (filter.ids !== null && filter.missing.length > 0) {
        outcome.manual.push({
          title: `Webhook ${hook.url} covers inboxes that are not on BillionSend yet`,
          detail: `${filter.missing.join(", ")} were left out of its inbox filter; add them to the webhook once they exist.`,
        });
      }
      if (hook.pod_ids && hook.pod_ids.length > 0) {
        outcome.manual.push({
          title: `Webhook ${hook.url} was limited to pods`,
          detail:
            "The migration does not create pods: the webhook is limited to the inboxes those pods held today, so an inbox added to a pod later is not covered.",
        });
      }
      if (!apply) {
        outcome.webhooks.push({ endpoint: hook.url, status: "planned", events, dropped });
        continue;
      }
      const carried = carriesSecret(hook.secret);
      const made = await target.createWebhook({
        endpoint: hook.url,
        events,
        inboxIds: filter.ids,
        signingSecret: carried ? hook.secret : null,
      });
      if (!made.ok) {
        outcome.webhooks.push({
          endpoint: hook.url,
          status: "failed",
          events,
          dropped,
          detail: made.message,
        });
        outcome.failures.push({ resource: "webhooks", key: hook.url, message: made.message });
        continue;
      }
      if (!hook.enabled) {
        const off = await target.disableWebhook(made.id);
        if (!off.ok) {
          // Left enabled where AgentMail had it off: never report it as created disabled.
          outcome.webhooks.push({
            endpoint: hook.url,
            status: "failed",
            events,
            dropped,
            detail: `created but could not be disabled: ${off.message}`,
          });
          outcome.failures.push({
            resource: "webhooks",
            key: hook.url,
            message: `created enabled, and disabling it failed (${off.message}); disable it by hand`,
          });
          continue;
        }
      }
      outcome.webhooks.push({
        endpoint: hook.url,
        status: "created",
        events,
        dropped,
        ...(carried ? {} : { newSecret: made.signingSecret }),
        ...(hook.enabled ? {} : { detail: "created disabled, as it was" }),
      });
    }
  }

  // --- messages ------------------------------------------------------------------------------
  if (selected.has("messages")) {
    const state = loadState(ctx.cwd, sides.baseUrl);
    const save = () => writePrivateJson(stateFile(ctx.cwd), state);
    if (apply) {
      save();
      if (ensureGitignored(ctx.cwd)) ctx.out.write("Added .billionsend/ to .gitignore.\n");
    }
    for (const inbox of moving) {
      const targetId = targetIdOf.get(inbox.inbox_id.toLowerCase());
      const threads = snap.threads.get(inbox.inbox_id) ?? [];
      const row = {
        inbox: inbox.email.toLowerCase(),
        total: threads.reduce((n, t) => n + t.message_count, 0),
        imported: 0,
        duplicate: 0,
        sent: 0,
        tooOld: 0,
        tooLarge: 0,
        failed: 0,
        pending: 0,
      };
      outcome.messages.push(row);
      if (!apply || targetId === undefined) {
        row.pending =
          row.total - threads.reduce((n, t) => n + (state.threads[t.thread_id]?.length ?? 0), 0);
        continue;
      }
      const step = ctx.progress.step(`Messages ${inbox.email}`);
      let n = 0;
      let stopped = false;
      for (const thread of threads) {
        if (stopped) break;
        const done = new Set(state.threads[thread.thread_id] ?? []);
        if (done.size >= thread.message_count) {
          n += thread.message_count;
          step.update(n, row.total);
          continue;
        }
        for (const message of await source.threadMessages(thread.thread_id)) {
          n += 1;
          step.update(n, row.total);
          if (done.has(message.message_id)) continue;
          const finish = () => {
            done.add(message.message_id);
            state.threads[thread.thread_id] = [...done];
          };
          const fail = (why: string) => {
            row.failed += 1;
            outcome.failures.push({ resource: "messages", key: message.message_id, message: why });
          };
          if (isOutgoing(message.from, inbox.email)) {
            row.sent += 1;
            finish();
            continue;
          }
          const raw = await source.rawMessage(inbox.inbox_id, message.message_id, message.size);
          if (!raw.ok) {
            if (raw.reason.startsWith("larger than")) {
              row.tooLarge += 1;
              finish();
            } else {
              fail(raw.reason);
            }
            continue;
          }
          const result = await target.importMessage({
            inboxId: targetId,
            raw: raw.raw,
            receivedAt: message.timestamp,
            threadKey: thread.thread_id,
            read: isRead(message.labels),
          });
          if (result.ok) {
            if (result.status === "duplicate") row.duplicate += 1;
            else row.imported += 1;
            finish();
          } else if (result.name === "message_too_old") {
            row.tooOld += 1;
            finish();
          } else if (result.name === "message_too_large") {
            row.tooLarge += 1;
            finish();
          } else if (result.name === "plan_limit_reached") {
            // The plan's received-mail storage is full: every message after this one would be refused the same.
            fail(result.message);
            stopped = true;
            break;
          } else {
            fail(result.message);
          }
          if (n % 25 === 0) save();
        }
      }
      save();
      step.done(`${formatNumber(row.imported)} imported`);
    }
  }
  return outcome;
}

/** Whether a plan still has something to write. */
function hasWork(o: Outcome): boolean {
  return (
    o.domains.some((d) => d.status === "planned") ||
    o.inboxes.some((i) => i.status === "planned" || i.status === "pending") ||
    o.webhooks.some((w) => w.status === "planned" || w.status === "pending") ||
    o.suppressions?.status === "planned" ||
    o.messages.some((m) => m.pending > 0)
  );
}

/**
 * The AgentMail migration. `plan` reads and reports; `migrate` shows the plan,
 * asks, then writes. Exit 0; 2 for `plan` when there is something to write; 3
 * when some items failed.
 */
export async function runAgentMail(ctx: Context, mode: "plan" | "migrate"): Promise<number> {
  const { config, out } = ctx;
  const selected = new Set<AgentMailResource>(
    (config.agentmailOnly ?? AGENTMAIL_RESOURCES).filter((r) => !config.agentmailSkip.includes(r)),
  );
  const sides = await connect(ctx);
  out.write(`\n${heading("Reading AgentMail")}\n`);
  const snap = await readSnapshot(sides, selected);
  out.write(
    `  ${pluralize(snap.amDomains.length, "domain")} · ${pluralize(snap.amInboxes.length, "inbox", "inboxes")} · ${pluralize(snap.amWebhooks.length, "webhook")}\n`,
  );
  const planned = await execute(ctx, sides, snap, selected, false);
  const paths = migratePaths(ctx.cwd);
  if (mode === "plan") {
    const reportPath = writeReport(paths, planned, config.report, false);
    if (config.json) ctx.stdout.write(`${JSON.stringify(planned, null, 2)}\n`);
    else {
      out.write(`\n${heading("Plan")}\n${renderSummary(planned, false)}\nReport: ${reportPath}\n`);
    }
    return hasWork(planned) ? 2 : 0;
  }
  out.write(`\n${heading("Plan")}\n${renderSummary(planned, false)}\n`);
  if (!hasWork(planned)) {
    out.write("Nothing to do.\n");
    if (config.json) ctx.stdout.write(`${JSON.stringify(planned, null, 2)}\n`);
    return 0;
  }
  if (!config.yes && !(await confirmPrompt(ctx.rl, { label: "Apply this plan?" }))) {
    out.write("Nothing applied.\n");
    return 0;
  }
  out.write(`\n${heading("Applying")}\n`);
  const done = await execute(ctx, sides, snap, selected, true);
  const reportPath = writeReport(paths, done, config.report, true);
  if (config.json) ctx.stdout.write(`${JSON.stringify(done, null, 2)}\n`);
  else out.write(`\n${heading("Done")}\n${renderSummary(done, true)}\nReport: ${reportPath}\n`);
  return done.failures.length > 0 ? 3 : 0;
}
