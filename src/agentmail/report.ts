import type { DnsRecord } from "../model.js";
import { type MigratePaths, writePrivate } from "../paths.js";
import { SYM } from "../theme.js";
import { formatNumber, pluralize } from "../utils.js";
import { SDK_ROWS } from "./sdk-notes.js";

export type ItemStatus = "created" | "exists" | "planned" | "pending" | "failed" | "skipped";

export interface Outcome {
  version: 1;
  baseUrl: string;
  domains: { name: string; status: ItemStatus; records: DnsRecord[]; detail?: string }[];
  inboxes: { source: string; target: string | null; status: ItemStatus; detail?: string }[];
  suppressions: { emails: number; domains: number; status: ItemStatus; detail?: string } | null;
  webhooks: {
    endpoint: string;
    status: ItemStatus;
    events: string[];
    dropped: string[];
    /** Minted by BillionSend: printed once, never written to a file. */
    newSecret?: string;
    detail?: string;
  }[];
  messages: {
    inbox: string;
    total: number;
    imported: number;
    duplicate: number;
    sent: number;
    tooOld: number;
    tooLarge: number;
    failed: number;
    pending: number;
  }[];
  manual: { title: string; detail: string }[];
  failures: { resource: string; key: string; message: string }[];
}

export const newOutcome = (baseUrl: string): Outcome => ({
  version: 1,
  baseUrl,
  domains: [],
  inboxes: [],
  suppressions: null,
  webhooks: [],
  messages: [],
  manual: [],
  failures: [],
});

const count = <T>(rows: readonly T[], status: ItemStatus, of: (row: T) => ItemStatus): number =>
  rows.filter((row) => of(row) === status).length;

function tally(rows: readonly { status: ItemStatus }[]): string {
  const parts: string[] = [];
  for (const status of ["created", "planned", "exists", "pending", "skipped", "failed"] as const) {
    const n = count(rows, status, (r) => r.status);
    if (n > 0) parts.push(`${formatNumber(n)} ${status}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "none";
}

/** The terminal summary: counts per resource, what needs a person, and any secret minted (shown once). */
export function renderSummary(o: Outcome, applied: boolean): string {
  const lines: string[] = [];
  lines.push(`  Domains     ${tally(o.domains)}`);
  lines.push(`  Inboxes     ${tally(o.inboxes)}`);
  if (o.suppressions) {
    const s = o.suppressions;
    lines.push(
      `  Send blocks ${s.status} · ${pluralize(s.emails, "address", "addresses")}, ${pluralize(s.domains, "domain")}`,
    );
  }
  lines.push(`  Webhooks    ${tally(o.webhooks)}`);
  const sum = (
    key: "total" | "imported" | "duplicate" | "sent" | "tooOld" | "tooLarge" | "failed" | "pending",
  ) => o.messages.reduce((n, m) => n + m[key], 0);
  if (o.messages.length > 0) {
    lines.push(
      applied
        ? `  Messages    ${formatNumber(sum("imported"))} imported · ${formatNumber(sum("duplicate"))} already there · ${formatNumber(sum("sent"))} sent by the inbox, not imported · ${formatNumber(sum("tooOld"))} older than the retention window · ${formatNumber(sum("tooLarge"))} too large · ${formatNumber(sum("failed"))} failed`
        : `  Messages    ${formatNumber(sum("total"))} found · ${formatNumber(sum("pending"))} not imported yet`,
    );
  }
  const pendingDns = o.domains.filter((d) => d.status === "created" || d.status === "planned");
  if (pendingDns.length > 0) {
    lines.push(
      `\n${SYM.note} ${pluralize(pendingDns.length, "domain")} need DNS records before their inboxes can be created; the report lists them. Run the command again once the domains verify.`,
    );
  }
  for (const m of o.manual) lines.push(`${SYM.manual} ${m.title}`);
  for (const w of o.webhooks) {
    if (w.newSecret) {
      lines.push(`\nNew signing secret for ${w.endpoint} (shown once): ${w.newSecret}`);
    }
  }
  if (o.failures.length > 0) {
    lines.push(`\n${SYM.err} ${pluralize(o.failures.length, "item")} failed:`);
    for (const f of o.failures.slice(0, 20)) lines.push(`  ${f.resource} ${f.key}: ${f.message}`);
    if (o.failures.length > 20) lines.push(`  … and ${o.failures.length - 20} more, in the report`);
  }
  return `${lines.join("\n")}\n`;
}

const cell = (s: string): string => s.replaceAll("|", "\\|").replaceAll("\n", " ");

/** The report file: the address map, the DNS to publish, the MX switch, what was left out, the SDK calls to rewrite. */
export function renderReport(o: Outcome, applied: boolean): string {
  const out: string[] = [];
  out.push(`# AgentMail migration ${applied ? "report" : "plan"}`, "");
  out.push(`Target: ${o.baseUrl}`, "");
  out.push("## Addresses", "");
  if (o.inboxes.length === 0) out.push("No inboxes were read.", "");
  else {
    out.push("| AgentMail address | BillionSend address | Status |", "| --- | --- | --- |");
    for (const i of o.inboxes) {
      out.push(
        `| ${cell(i.source)} | ${cell(i.target ?? "-")} | ${i.status}${i.detail ? `: ${cell(i.detail)}` : ""} |`,
      );
    }
    out.push(
      "",
      "An inbox on a domain you own keeps its address. An inbox on AgentMail's own domain cannot: it got the same name on your BillionSend shared inbox address. Every sender that wrote to the old address must be given the new one.",
      "",
    );
  }
  out.push("## Domains and the MX switch", "");
  if (o.domains.length === 0) out.push("No domains were read.", "");
  for (const d of o.domains) {
    out.push(`### ${d.name} (${d.status}${d.detail ? `: ${d.detail}` : ""})`, "");
    if (d.records.length > 0) {
      out.push(
        "| Record | Name | Type | Value | Priority | Status |",
        "| --- | --- | --- | --- | --- | --- |",
      );
      for (const r of d.records) {
        out.push(
          `| ${cell(r.record)} | ${cell(r.name)} | ${r.type} | ${cell(r.value)} | ${r.priority ?? ""} | ${r.status ?? ""} |`,
        );
      }
      out.push("");
    }
  }
  out.push(
    "Moving a domain's mail without losing any:",
    "",
    "1. A day before, lower the TTL of the domain's MX records to 300 seconds or less.",
    "2. Publish BillionSend's records (the table above) and wait until the domain shows verified. Run this command again: it turns receiving on and creates the inboxes on the domain.",
    "3. Add BillionSend's MX records beside AgentMail's, at the same priority. Mail then reaches either side; a sender that cannot connect to one tries the other, and a sender that gets no answer from any retries for days.",
    "4. Run this command again after a few minutes, then again after you remove AgentMail's MX records: each run imports what AgentMail received in between, and sends nothing twice (BillionSend answers `duplicate` to a message it already holds).",
    "5. Remove AgentMail's MX records. Keep the AgentMail account until the last run shows nothing left to import.",
    "",
  );
  if (o.messages.length > 0) {
    out.push("## Messages", "");
    out.push(
      "| Inbox | Found | Imported | Already there | Sent by the inbox | Older than retention | Too large | Failed |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const m of o.messages) {
      out.push(
        `| ${cell(m.inbox)} | ${m.total} | ${m.imported} | ${m.duplicate} | ${m.sent} | ${m.tooOld} | ${m.tooLarge} | ${m.failed} |`,
      );
    }
    out.push(
      "",
      "Only mail the inbox received is imported, with its time and read state, grouped in the threads AgentMail had. Mail the inbox sent stays in AgentMail. A message older than your plan's received-mail retention window is not imported, because BillionSend would remove it at once. A message over 25 MiB is not imported. Imported mail spends no receiving allowance, is not screened or forwarded and announces nothing (no webhook, no event stream entry).",
      "",
    );
  }
  out.push("## Webhooks", "");
  if (o.webhooks.length === 0) out.push("No webhooks were read.", "");
  for (const w of o.webhooks) {
    out.push(
      `- ${w.endpoint}: ${w.status}${w.detail ? ` (${w.detail})` : ""}; events ${w.events.length > 0 ? w.events.join(", ") : "none"}${w.dropped.length > 0 ? `; no equivalent for ${w.dropped.join(", ")}` : ""}${w.newSecret ? "; a new signing secret was minted (shown once in the terminal)" : ""}`,
    );
  }
  out.push("");
  if (o.suppressions) {
    out.push(
      "## Send block list",
      "",
      `${o.suppressions.status}: ${pluralize(o.suppressions.emails, "address", "addresses")} and ${pluralize(o.suppressions.domains, "domain")} as manual suppressions.`,
      "",
    );
  }
  out.push("## Not migrated", "");
  if (o.manual.length === 0) out.push("Nothing was left out.", "");
  for (const m of o.manual) out.push(`- **${m.title}.** ${m.detail}`);
  out.push(
    "",
    "Also not migrated: messages the inbox sent, drafts, custom labels, pods, calendars and API keys (create pods with `pods.create`, and new keys in the dashboard).",
    "",
  );
  if (o.failures.length > 0) {
    out.push("## Failures", "");
    for (const f of o.failures) out.push(`- ${f.resource} ${f.key}: ${f.message}`);
    out.push("");
  }
  out.push("## Rewriting your code", "");
  out.push(
    "BillionSend does not imitate AgentMail's API. The calls change; the Python and TypeScript SDKs share these names (Python writes them in snake_case).",
    "",
    "| AgentMail | BillionSend | Notes |",
    "| --- | --- | --- |",
  );
  for (const r of SDK_ROWS)
    out.push(`| \`${cell(r.agentmail)}\` | \`${cell(r.billionsend)}\` | ${cell(r.note)} |`);
  out.push("");
  return out.join("\n");
}

/** Writes the markdown report and the JSON beside it; webhook secrets stay out of both. Returns the markdown path. */
export function writeReport(
  paths: MigratePaths,
  outcome: Outcome,
  override: string | null,
  applied: boolean,
): string {
  const safe: Outcome = {
    ...outcome,
    webhooks: outcome.webhooks.map(({ newSecret: _secret, ...rest }) => rest),
  };
  const md = override ?? `${paths.dir}/agentmail-report.md`;
  writePrivate(md, renderReport(safe, applied));
  writePrivate(`${paths.dir}/agentmail-report.json`, `${JSON.stringify(safe, null, 2)}\n`);
  return md;
}
