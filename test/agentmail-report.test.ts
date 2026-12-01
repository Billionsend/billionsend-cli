import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { newOutcome, renderReport, renderSummary, writeReport } from "../src/agentmail/report.js";
import { migratePaths } from "../src/paths.js";

/*
 * What the AgentMail report says for the outcomes a run can end in, and that the
 * secret BillionSend minted for a webhook never reaches a file.
 */

const row = (inbox: string, over: Partial<ReturnType<typeof messageRow>> = {}) => ({
  ...messageRow(inbox),
  ...over,
});
const messageRow = (inbox: string) => ({
  inbox,
  total: 10,
  imported: 4,
  duplicate: 1,
  sent: 2,
  tooOld: 1,
  tooLarge: 1,
  failed: 1,
  pending: 3,
});

describe("renderSummary", () => {
  it("counts each resource by status and says 'none' for one with no rows", () => {
    const o = newOutcome("https://api.billionsend.test");
    o.inboxes.push(
      { source: "a@x.test", target: "a@x.test", status: "created" },
      { source: "b@x.test", target: "b@x.test", status: "created" },
      { source: "c@x.test", target: null, status: "failed", detail: "not an address" },
    );
    const text = renderSummary(o, true);
    expect(text).toContain("Inboxes     2 created · 1 failed");
    expect(text).toContain("Domains     none");
    expect(text).toContain("Webhooks    none");
    // Nothing read from the messages or the send block list: neither line is written.
    expect(text).not.toContain("Messages");
    expect(text).not.toContain("Send blocks");
  });

  it("reports the send block list with its status and counts", () => {
    const o = newOutcome("https://api.billionsend.test");
    o.suppressions = { emails: 1, domains: 2, status: "planned" };
    expect(renderSummary(o, false)).toContain("Send blocks planned · 1 address, 2 domains");
  });

  it("totals the messages after an apply and before it, differently", () => {
    const o = newOutcome("https://api.billionsend.test");
    o.messages.push(row("a@x.test"), row("b@x.test", { total: 5, imported: 0, pending: 5 }));
    expect(renderSummary(o, true)).toContain(
      "Messages    4 imported · 2 already there · 4 sent by the inbox, not imported · 2 older than the retention window · 2 too large · 2 failed",
    );
    expect(renderSummary(o, false)).toContain("Messages    15 found · 8 not imported yet");
  });

  it("points at DNS for a domain that is created or planned, not for one that exists", () => {
    const o = newOutcome("https://api.billionsend.test");
    o.domains.push(
      { name: "a.test", status: "created", records: [] },
      { name: "b.test", status: "planned", records: [] },
      { name: "c.test", status: "exists", records: [] },
    );
    expect(renderSummary(o, true)).toContain("2 domains need DNS records");
    o.domains = [{ name: "c.test", status: "exists", records: [] }];
    expect(renderSummary(o, true)).not.toContain("need DNS records");
  });

  it("prints the manual items and a minted secret once, and not the secret of a webhook that carried its own", () => {
    const o = newOutcome("https://api.billionsend.test");
    o.manual.push({ title: "Inbox a@x.test has a signature", detail: "d" });
    o.webhooks.push(
      {
        endpoint: "https://h.test/new",
        status: "created",
        events: [],
        dropped: [],
        newSecret: "whsec_minted",
      },
      { endpoint: "https://h.test/kept", status: "created", events: [], dropped: [] },
    );
    const text = renderSummary(o, true);
    expect(text).toContain("Inbox a@x.test has a signature");
    expect(text).toContain("New signing secret for https://h.test/new (shown once): whsec_minted");
    expect(text).not.toContain("https://h.test/kept (shown once)");
  });

  it("lists twenty failures and counts the rest", () => {
    const o = newOutcome("https://api.billionsend.test");
    for (let i = 0; i < 23; i++) {
      o.failures.push({ resource: "messages", key: `m${i}`, message: "refused" });
    }
    const text = renderSummary(o, true);
    expect(text).toContain("23 items failed:");
    expect(text).toContain("messages m19: refused");
    expect(text).not.toContain("messages m20: refused");
    expect(text).toContain("… and 3 more, in the report");

    o.failures = o.failures.slice(0, 20);
    expect(renderSummary(o, true)).not.toContain("more, in the report");
  });
});

describe("renderReport", () => {
  it("says so when nothing was read, and calls an unapplied run a plan", () => {
    const md = renderReport(newOutcome("https://api.billionsend.test"), false);
    expect(md).toContain("# AgentMail migration plan");
    expect(md).toContain("No inboxes were read.");
    expect(md).toContain("No domains were read.");
    expect(md).toContain("No webhooks were read.");
    expect(md).toContain("Nothing was left out.");
    expect(md).not.toContain("## Messages");
    expect(md).not.toContain("## Send block list");
    expect(md).not.toContain("## Failures");
  });

  it("writes every table: addresses, DNS records, messages, webhooks, the send block list and failures", () => {
    const o = newOutcome("https://api.billionsend.test");
    o.inboxes.push(
      {
        source: "a@x.test",
        target: "a@x.test",
        status: "pending",
        detail: "x.test is not verified | yet",
      },
      { source: "b@agentmail.to", target: null, status: "failed" },
    );
    o.domains.push(
      {
        name: "x.test",
        status: "failed",
        detail: "refused",
        records: [
          {
            record: "SPF",
            name: "send.x.test",
            type: "MX",
            value: "mx.example",
            priority: 10,
            status: "pending",
          },
          { record: "DKIM", name: "k._domainkey.x.test", type: "CNAME", value: "k.example" },
        ],
      },
      { name: "y.test", status: "planned", records: [] },
    );
    o.messages.push(messageRow("a@x.test"));
    o.webhooks.push(
      {
        endpoint: "https://h.test/a",
        status: "created",
        events: ["email.received"],
        dropped: ["calendar.event.created"],
        newSecret: "whsec_x",
        detail: "created disabled, as it was",
      },
      { endpoint: "https://h.test/b", status: "skipped", events: [], dropped: [] },
    );
    o.suppressions = { emails: 1, domains: 1, status: "created" };
    o.manual.push({ title: "Inbox a@x.test has a signature", detail: "Not migrated." });
    o.failures.push({ resource: "inboxes", key: "b@agentmail.to", message: "not an address" });

    const md = renderReport(o, true);
    expect(md).toContain("# AgentMail migration report");
    // A pipe inside a cell is escaped, a missing target is a dash.
    expect(md).toContain("| a@x.test | a@x.test | pending: x.test is not verified \\| yet |");
    expect(md).toContain("| b@agentmail.to | - | failed |");
    expect(md).toContain("### x.test (failed: refused)");
    expect(md).toContain("### y.test (planned)");
    expect(md).toContain("| SPF | send.x.test | MX | mx.example | 10 | pending |");
    expect(md).toContain("| DKIM | k._domainkey.x.test | CNAME | k.example |  |  |");
    expect(md).toContain("| a@x.test | 10 | 4 | 1 | 2 | 1 | 1 | 1 |");
    expect(md).toContain(
      "- https://h.test/a: created (created disabled, as it was); events email.received; no equivalent for calendar.event.created; a new signing secret was minted (shown once in the terminal)",
    );
    expect(md).toContain("- https://h.test/b: skipped; events none");
    expect(md).toContain("created: 1 address and 1 domain as manual suppressions.");
    expect(md).toContain("- **Inbox a@x.test has a signature.** Not migrated.");
    expect(md).toContain("- inboxes b@agentmail.to: not an address");
    expect(md).not.toContain("whsec_x");
  });
});

describe("writeReport", () => {
  const outcome = () => {
    const o = newOutcome("https://api.billionsend.test");
    o.webhooks.push({
      endpoint: "https://h.test/a",
      status: "created",
      events: ["email.received"],
      dropped: [],
      newSecret: "whsec_secret-value",
    });
    return o;
  };

  it("writes the markdown and the JSON under .billionsend and keeps minted secrets out of both", () => {
    const cwd = mkdtempSync(join(tmpdir(), "billionsend-agentmail-report-"));
    const paths = migratePaths(cwd);
    const md = writeReport(paths, outcome(), null, true);
    expect(md).toBe(join(paths.dir, "agentmail-report.md"));
    const json = readFileSync(join(paths.dir, "agentmail-report.json"), "utf8");
    expect(JSON.parse(json).webhooks[0].endpoint).toBe("https://h.test/a");
    expect(json).not.toContain("whsec_secret-value");
    expect(readFileSync(md, "utf8")).not.toContain("whsec_secret-value");
  });

  it("writes the markdown where --report says, and the JSON still beside the state", () => {
    const cwd = mkdtempSync(join(tmpdir(), "billionsend-agentmail-report-"));
    const paths = migratePaths(cwd);
    const custom = join(cwd, "my-report.md");
    expect(writeReport(paths, outcome(), custom, false)).toBe(custom);
    expect(readFileSync(custom, "utf8")).toContain("# AgentMail migration plan");
    expect(existsSync(join(paths.dir, "agentmail-report.json"))).toBe(true);
    expect(existsSync(join(paths.dir, "agentmail-report.md"))).toBe(false);
  });
});
