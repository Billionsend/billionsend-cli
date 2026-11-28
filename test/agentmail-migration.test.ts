import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Outcome } from "../src/agentmail/report.js";
import { main } from "../src/index.js";
import { migratePaths } from "../src/paths.js";
import { type ContractApi, startContractApi } from "./helpers/contract-api.js";
import { type FakeAgentMail, startFakeAgentMail } from "./helpers/fake-agentmail.js";

/*
 * An AgentMail account moved in-process against a fake AgentMail (its documented
 * response formats) and the contract API: what is created, what is imported with
 * which state, what is left out and why, and that a second run changes nothing.
 */

let fake: FakeAgentMail;
let api: ContractApi;
let cwd: string;

function collector() {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      text += String(chunk);
      callback();
    },
  });
  return {
    stream,
    get text() {
      return text;
    },
  };
}

async function run(argv: string[], env: Record<string, string> = {}) {
  const input = new PassThrough();
  input.end("");
  const stdout = collector();
  const stderr = collector();
  const code = await main(argv, {
    stdin: input,
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {
      AGENTMAIL_API_KEY: fake.token,
      AGENTMAIL_BASE_URL: fake.url,
      BILLIONSEND_API_KEY: api.apiKey,
      BILLIONSEND_BASE_URL: api.baseUrl,
      ...env,
    },
    cwd,
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

// The source is paced at --rps; the fake needs no gentleness.
const migrate = (...extra: string[]) =>
  run(["migrate", "--from", "agentmail", "--yes", "--non-interactive", "--rps", "100", ...extra]);

const report = (): Outcome =>
  JSON.parse(readFileSync(join(migratePaths(cwd).dir, "agentmail-report.json"), "utf8")) as Outcome;

const inbox = (address: string) =>
  [...api.store.inboxes.values()].find((i) => i.emailAddress === address);

/** The messages of an inbox as the contract API holds them, by subject line. */
const imported = (address: string) =>
  [...(inbox(address)?.messages.values() ?? [])].map((m) => ({
    subject: /^Subject: (.*)$/m.exec(m.raw)?.[1] ?? "",
    thread: m.threadKey,
    read: m.read,
  }));

beforeEach(async () => {
  [fake, api] = await Promise.all([
    startFakeAgentMail(undefined, { pageSize: 2 }),
    startContractApi({ sharedInboxDomain: "billionsend.test", slug: "acme" }),
  ]);
  cwd = mkdtempSync(join(tmpdir(), "billionsend-agentmail-"));
});

afterEach(async () => {
  await Promise.all([fake.close(), api.stop()]);
});

const verifyDomain = () => {
  const domain = [...api.store.domains.values()].find((d) => d.name === "acme.test");
  if (!domain) throw new Error("acme.test was not created");
  domain.status = "verified";
};

describe("migrate plan --from agentmail", { timeout: 30_000 }, () => {
  it("only reads: nothing is written to either side, and it exits 2 while there is work", async () => {
    const result = await run([
      "migrate",
      "plan",
      "--from",
      "agentmail",
      "--non-interactive",
      "--rps",
      "100",
    ]);
    expect(result.code).toBe(2);
    expect(fake.writes).toEqual([]);
    expect(api.store.inboxes.size).toBe(0);
    expect(api.store.domains.size).toBe(1); // the shared one the contract API starts with
    expect(api.store.suppressions.size).toBe(0);
    expect(existsSync(join(migratePaths(cwd).dir, "agentmail-report.md"))).toBe(true);
    const plan = report();
    expect(plan.inboxes.map((i) => [i.source, i.status])).toEqual([
      ["support@acme.test", "pending"],
      ["agent1@agentmail.to", "planned"],
      ["retired@agentmail.to", "skipped"],
    ]);
  });

  it("walks every page of a paged list", async () => {
    await run(["migrate", "plan", "--from", "agentmail", "--non-interactive", "--rps", "100"]);
    const inboxPages = fake.requests.filter((r) => r.path.startsWith("/v0/inboxes?"));
    // Three inboxes at two a page: the second page was asked for with its token.
    expect(inboxPages.some((r) => r.path.includes("page_token=2"))).toBe(true);
  });
});

describe("migrate --from agentmail", { timeout: 90_000 }, () => {
  it("creates what it can, waits for the domain's DNS, then finishes on the second run", async () => {
    const first = await migrate();
    expect(first.code).toBe(0);
    // The domain is added with its records; the inbox on it waits for verification.
    const domain = [...api.store.domains.values()].find((d) => d.name === "acme.test");
    expect(domain?.status).toBe("pending");
    expect(inbox("support@acme.test")).toBeUndefined();
    // The shared-domain inbox needs no DNS: same name, the team's shared address.
    expect(inbox("agent1@acme.billionsend.test")).toBeDefined();
    // Its own list is a reply block only: the organization's receive allow list still applies to it.
    expect(inbox("agent1@acme.billionsend.test")?.safety).toEqual({
      accept_from: "allowlist",
      allowlist: ["*@partner.example", "vip@friend.example"],
    });
    expect(fake.writes).toEqual([]);
    const afterFirst = report();
    expect(afterFirst.inboxes.find((i) => i.source === "support@acme.test")).toMatchObject({
      status: "pending",
    });

    verifyDomain();
    const second = await migrate();
    expect(second.code).toBe(0);
    const support = inbox("support@acme.test");
    expect(support).toBeDefined();
    expect(support?.fromName).toBe("Acme Support");
    // The org's receive allow list became the inbox's allowlist; a domain entry is "*@domain".
    expect(support?.safety).toEqual({
      accept_from: "allowlist",
      allowlist: ["*@partner.example", "vip@friend.example"],
    });
    expect(api.store.domains.size).toBe(2);
  });

  it("imports received mail with its time, thread and read state, and leaves the rest", async () => {
    await migrate();
    verifyDomain();
    await migrate();
    const support = imported("support@acme.test");
    // m1 and m3 share a thread; m2 was sent by the inbox; m5 is past retention; m6 is over 25 MiB.
    expect(support.map((m) => m.subject).sort()).toEqual([
      "Invoice question",
      "Re: Where is my order",
      "Where is my order",
    ]);
    const bySubject = Object.fromEntries(support.map((m) => [m.subject, m]));
    expect(bySubject["Where is my order"]).toMatchObject({ thread: "t1", read: true });
    expect(bySubject["Re: Where is my order"]).toMatchObject({ thread: "t1", read: false });
    expect(bySubject["Invoice question"]).toMatchObject({ thread: "t2", read: false });
    const agent = imported("agent1@acme.billionsend.test");
    expect(agent.map((m) => [m.subject, m.thread, m.read])).toEqual([
      ["Your code is 123456", "t5", false],
      ["Your code is 654321", "t5", true],
    ]);
    // A deactivated inbox is not created and none of its mail is read.
    expect([...api.store.inboxes.values()].some((i) => i.emailAddress.startsWith("retired"))).toBe(
      false,
    );
    const rows = report().messages;
    expect(rows.find((m) => m.inbox === "support@acme.test")).toMatchObject({
      imported: 3,
      sent: 1,
      tooOld: 1,
      tooLarge: 1,
      failed: 0,
    });
    // The signed download URL never received the AgentMail key.
    expect(fake.downloadAuth.every((a) => a === undefined)).toBe(true);
    expect(fake.writes).toEqual([]);
  });

  it("repeats without importing or creating anything twice, even with its state file gone", async () => {
    await migrate();
    verifyDomain();
    await migrate();
    const counts = () => ({
      inboxes: api.store.inboxes.size,
      messages: [...api.store.inboxes.values()].reduce((n, i) => n + i.messages.size, 0),
      webhooks: api.store.webhooks.size,
      suppressions: api.store.suppressions.size,
      domains: api.store.domains.size,
    });
    const before = counts();
    const again = await migrate();
    expect(again.code).toBe(0);
    expect(counts()).toEqual(before);
    // Without the state file every message is sent again, and BillionSend answers duplicate.
    const { unlinkSync } = await import("node:fs");
    unlinkSync(join(migratePaths(cwd).dir, "agentmail-state.json"));
    const lost = await migrate();
    expect(lost.code).toBe(0);
    expect(counts()).toEqual(before);
    const rows = report().messages;
    expect(rows.find((m) => m.inbox === "support@acme.test")?.duplicate).toBe(3);
  });

  it("maps webhooks, carries a valid secret and mints the rest", async () => {
    const first = await migrate();
    // The disabled webhook with a secret that is not a whsec_ one is created at once, disabled as it was, with a new secret shown once.
    const hooks = () => [...api.store.webhooks.values()];
    const all = hooks().find((h) => h.endpoint === "https://hooks.acme.test/all");
    expect(all?.status).toBe("disabled");
    expect(report().webhooks.find((w) => w.endpoint.endsWith("/all"))?.detail).toBe(
      "created disabled, as it was",
    );
    expect(first.stdout + first.stderr).toContain("New signing secret");
    expect(
      readFileSync(join(migratePaths(cwd).dir, "agentmail-report.json"), "utf8"),
    ).not.toContain(all?.secret ?? "unreachable");
    // The one limited to an inbox waits for the inbox, which waits for the domain.
    expect(hooks().map((h) => h.endpoint)).toEqual(["https://hooks.acme.test/all"]);
    verifyDomain();
    await migrate();
    expect(
      hooks()
        .map((h) => h.endpoint)
        .sort(),
    ).toEqual(["https://hooks.acme.test/all", "https://hooks.acme.test/inbound"]);
    const inbound = hooks().find((h) => h.endpoint === "https://hooks.acme.test/inbound");
    // message.received and message.opened have equivalents; the calendar event has none.
    expect([...(inbound?.events ?? [])].sort()).toEqual(["email.opened", "email.received"]);
    const created = api.bodies.filter((b) => b.operation === "POST /webhooks").map((b) => b.body);
    expect(
      created.find((b) => (b as { endpoint: string }).endpoint.endsWith("/inbound")),
    ).toMatchObject({
      inbox_ids: [expect.any(String)],
      signing_secret: `whsec_${Buffer.alloc(32, 7).toString("base64")}`,
    });
    // A webhook for events BillionSend has no equivalent for is left, and says so.
    expect(report().webhooks.find((w) => w.endpoint.endsWith("/calendar-only"))?.status).toBe(
      "skipped",
    );
  });

  it("turns the organization's send block list into manual suppressions and lists what has no equivalent", async () => {
    await migrate();
    const suppressions = [...api.store.suppressions.values()];
    expect(suppressions.map((s) => s.email ?? s.domain).sort()).toEqual([
      "blocked.example",
      "nope@blocked.example",
    ]);
    expect(suppressions.every((s) => s.origin === "manual")).toBe(true);
    const titles = report().manual.map((m) => m.title);
    expect(titles.some((t) => t.includes("receive block") && t.includes("1 entry"))).toBe(true);
    expect(titles.some((t) => t.includes("reply block"))).toBe(true);
    expect(titles.some((t) => t.includes("signature"))).toBe(true);
    expect(titles.some((t) => t.includes("deactivated"))).toBe(true);
  });

  it("writes the address map, the MX steps and the SDK table in the report", async () => {
    await migrate();
    const md = readFileSync(join(migratePaths(cwd).dir, "agentmail-report.md"), "utf8");
    expect(md).toContain("| agent1@agentmail.to | agent1@acme.billionsend.test | created |");
    expect(md).toContain("Moving a domain's mail without losing any");
    expect(md).toContain("inboxes.messages.send");
    expect(md).toContain("inboxes.threads.emails.reply");
  });

  it("--only limits what is touched", async () => {
    const result = await migrate("--only", "webhooks");
    expect(result.code).toBe(0);
    expect(api.store.inboxes.size).toBe(0);
    // Without inboxes on BillionSend, the webhook limited to one has nothing to point at; the other takes every inbox.
    expect([...api.store.webhooks.values()].map((h) => h.endpoint)).toEqual([
      "https://hooks.acme.test/all",
    ]);
  });

  it("refuses the Resend-only subcommands and flags", async () => {
    const apply = await run(["migrate", "apply", "--from", "agentmail", "--yes"]);
    expect(apply.code).toBe(1);
    expect(apply.stderr).toContain("is for Resend");
    const segment = await run(["migrate", "--from", "agentmail", "--yes", "--segment", "x"]);
    expect(segment.code).toBe(1);
    const unknown = await run(["migrate", "--from", "agentmail", "--yes", "--only", "contacts"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("domains, inboxes, lists, webhooks, messages");
  });

  it("stops on a wrong AgentMail key without writing", async () => {
    const result = await run(["migrate", "--from", "agentmail", "--yes", "--non-interactive"], {
      AGENTMAIL_API_KEY: "wrong",
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("rejected the API key");
    expect(api.store.domains.size).toBe(1);
  });
});
