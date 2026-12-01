import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Outcome } from "../src/agentmail/report.js";
import { main } from "../src/index.js";
import { migratePaths } from "../src/paths.js";
import { type ContractApi, type InboxRow, startContractApi } from "./helpers/contract-api.js";
import {
  type FakeAccount,
  type FakeAgentMail,
  type FakeEntry,
  type FakeMessage,
  rawMessage,
  startFakeAgentMail,
} from "./helpers/fake-agentmail.js";

/*
 * The AgentMail migration's less travelled paths against the same fake AgentMail
 * and contract API as agentmail-migration.test.ts: answers a healthy API never
 * gives, a write refused half way, a message that cannot be fetched or imported,
 * a plan that has nothing to do, and a run that is declined.
 */

let fake: FakeAgentMail;
let api: ContractApi;
let cwd: string;
const open: (() => Promise<unknown>)[] = [];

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

interface RunOptions {
  env?: Record<string, string>;
  /** What stdin holds; with `tty` the run is interactive and the prompt reads it. */
  stdin?: string;
  tty?: boolean;
}

async function run(argv: string[], options: RunOptions = {}) {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  if (options.tty) input.isTTY = true;
  input.end(options.stdin ?? "");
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
      ...options.env,
    },
    cwd,
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

const migrate = (...extra: string[]) =>
  run(["migrate", "--from", "agentmail", "--yes", "--non-interactive", "--rps", "100", ...extra]);
const plan = (...extra: string[]) =>
  run(["migrate", "plan", "--from", "agentmail", "--non-interactive", "--rps", "100", ...extra]);

const report = (): Outcome =>
  JSON.parse(readFileSync(join(migratePaths(cwd).dir, "agentmail-report.json"), "utf8")) as Outcome;

const emptyAccount = (): FakeAccount => ({
  inboxes: [],
  domains: [],
  lists: { org: [], inbox: {} },
  webhooks: [],
  messages: {},
});

const stamp = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();

const mail = (
  id: string,
  thread: string,
  inbox: string,
  subject: string,
  daysAgo: number,
  extra: Partial<FakeMessage> = {},
): FakeMessage => ({
  id,
  thread,
  from: "Ann <ann@customer.example>",
  to: inbox,
  subject,
  timestamp: stamp(daysAgo),
  labels: ["received"],
  raw: rawMessage({ id, from: "ann@customer.example", to: inbox, subject, daysAgo }),
  ...extra,
});

/** An AgentMail account with one inbox on AgentMail's own domain, holding `messages`. */
const sharedInboxAccount = (messages: FakeMessage[]): FakeAccount => ({
  ...emptyAccount(),
  inboxes: [{ inbox_id: "box@agentmail.to", email: "box@agentmail.to", created_at: stamp(50) }],
  messages: { "box@agentmail.to": messages },
});

const entry = (
  direction: FakeEntry["direction"],
  list_type: FakeEntry["list_type"],
  value: string,
  extra: Partial<FakeEntry> = {},
): FakeEntry => ({
  direction,
  list_type,
  entry: value,
  entry_type: value.includes("@") ? "email" : "domain",
  ...extra,
});

interface Boot {
  account?: FakeAccount;
  override?: (path: string) => { status: number; body: unknown } | undefined;
  api?: Parameters<typeof startContractApi>[0];
}

async function boot({ account, override, api: apiOptions }: Boot = {}) {
  [fake, api] = await Promise.all([
    startFakeAgentMail(account ?? emptyAccount(), {
      pageSize: 100,
      ...(override ? { override } : {}),
    }),
    startContractApi({ sharedInboxDomain: "billionsend.test", slug: "acme", ...apiOptions }),
  ]);
  open.push(fake.close, api.stop);
}

const inboxOf = (address: string): InboxRow | undefined =>
  [...api.store.inboxes.values()].find((i) => i.emailAddress === address);

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "billionsend-agentmail-paths-"));
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((close) => close()));
});

const SLOW = { timeout: 60_000 };

describe("connecting", SLOW, () => {
  it("never sends the AgentMail key to the BillionSend host", async () => {
    await boot();
    const result = await run(["migrate", "plan", "--from", "agentmail", "--non-interactive"], {
      env: { AGENTMAIL_BASE_URL: api.baseUrl },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("is the BillionSend host");
    expect(api.bodies).toEqual([]);
  });

  it("passes on a refusal that is not about the key, instead of calling the key wrong", async () => {
    await boot({
      override: (path) =>
        path === "/v0/inboxes?limit=1"
          ? { status: 400, body: { name: "ValidationError", message: "limit is odd" } }
          : undefined,
    });
    const result = await plan();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("limit is odd");
    expect(result.stderr).not.toContain("rejected the API key");
  });

  it("stops the whole run when BillionSend refuses the key in the middle of a write", async () => {
    await boot({
      account: {
        ...emptyAccount(),
        domains: [{ domain_id: "d", domain: "acme.test", created_at: stamp(5) }],
      },
      api: {
        refuse: (operation) =>
          operation === "POST /domains"
            ? { status: 401, name: "invalid_api_key", message: "API key is invalid" }
            : undefined,
      },
    });
    const result = await migrate();
    expect(result.code).toBe(1);
    expect(existsSync(join(migratePaths(cwd).dir, "agentmail-report.json"))).toBe(false);
  });
});

describe("answers a healthy AgentMail does not give", SLOW, () => {
  it("fails on a list answered without its array", async () => {
    await boot({
      override: (path) => (path.startsWith("/v0/domains") ? { status: 200, body: {} } : undefined),
    });
    const result = await plan();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("GET /v0/domains answered without `domains`");
  });

  it("fails on a list whose page token comes round again, instead of reading it for ever", async () => {
    await boot({
      override: (path) =>
        path.startsWith("/v0/inboxes?") && path.includes("ascending")
          ? { status: 200, body: { inboxes: [], next_page_token: "same" } }
          : undefined,
    });
    const result = await plan();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("GET /v0/inboxes repeats its page token");
  });

  it("fails on a thread whose page token comes round again", async () => {
    await boot({
      account: sharedInboxAccount([mail("m1", "t1", "box@agentmail.to", "Hello", 3)]),
      override: (path) =>
        path.startsWith("/v0/threads/t1")
          ? { status: 200, body: { messages: [], next_page_token: "x" } }
          : undefined,
    });
    const result = await migrate();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("thread t1 repeats its page token");
  });

  it("ends a list at an empty page token and takes a thread with no messages key as empty", async () => {
    await boot({
      account: sharedInboxAccount([mail("m1", "t1", "box@agentmail.to", "Hello", 3)]),
      override: (path) => {
        if (path.startsWith("/v0/webhooks"))
          return { status: 200, body: { webhooks: [], next_page_token: "" } };
        if (path.startsWith("/v0/threads/t1")) return { status: 200, body: {} };
        return undefined;
      },
    });
    const result = await migrate();
    expect(result.code).toBe(0);
    expect(report().webhooks).toEqual([]);
    expect(report().messages[0]).toMatchObject({ total: 1, imported: 0, failed: 0 });
  });
});

describe("what is written", SLOW, () => {
  it("records a domain BillionSend refuses and says the inbox on it is not added yet", async () => {
    await boot({
      account: {
        ...emptyAccount(),
        domains: [{ domain_id: "d", domain: "nodot", created_at: stamp(9) }],
        inboxes: [{ inbox_id: "ops@nodot", email: "ops@nodot", created_at: stamp(8) }],
      },
    });
    const result = await migrate();
    expect(result.code).toBe(3);
    const outcome = report();
    expect(outcome.domains).toMatchObject([{ name: "nodot", status: "failed" }]);
    expect(outcome.inboxes).toMatchObject([
      { source: "ops@nodot", status: "pending", detail: "nodot is not added to BillionSend yet" },
    ]);
    expect(outcome.failures).toMatchObject([{ resource: "domains", key: "nodot" }]);
  });

  it("marks an address that is no address as failed, and a deactivated inbox as skipped", async () => {
    await boot({
      account: {
        ...emptyAccount(),
        inboxes: [
          { inbox_id: "broken", email: "broken", created_at: stamp(9) },
          {
            inbox_id: "gone@agentmail.to",
            email: "gone@agentmail.to",
            status: "deactivated",
            created_at: stamp(8),
          },
        ],
      },
    });
    // Nothing here can be written, so a run stops at the plan: the plan is where it is told.
    const result = await plan();
    expect(result.code).toBe(0);
    expect(report().failures).toMatchObject([{ resource: "inboxes", key: "broken" }]);
    expect(report().manual.some((m) => m.title.includes("deactivated"))).toBe(true);
    expect(report().inboxes).toMatchObject([
      { source: "broken", target: null, status: "failed", detail: "not an address" },
      { source: "gone@agentmail.to", status: "skipped" },
    ]);
  });

  it("fails an inbox on the shared domain when the team has none, and goes on to the next", async () => {
    await boot({
      account: {
        ...emptyAccount(),
        inboxes: [
          { inbox_id: "a@agentmail.to", email: "a@agentmail.to", created_at: stamp(9) },
          { inbox_id: "b@agentmail.to", email: "b@agentmail.to", created_at: stamp(8) },
        ],
      },
      api: { sharedInboxDomain: "" },
    });
    // No shared inbox domain: there is no address to name, and creating is refused.
    const result = await migrate();
    expect(result.code).toBe(3);
    expect(report().inboxes).toMatchObject([
      { source: "a@agentmail.to", target: null, status: "failed" },
      { source: "b@agentmail.to", target: null, status: "failed" },
    ]);
    expect(api.store.inboxes.size).toBe(0);
  });

  it("does not ask again to turn receiving on for a domain that already receives", async () => {
    const account = {
      ...emptyAccount(),
      domains: [{ domain_id: "d", domain: "acme.test", created_at: stamp(9) }],
      inboxes: [
        { inbox_id: "a@acme.test", email: "a@acme.test", created_at: stamp(8) },
        { inbox_id: "bob@other.test", email: "bob@other.test", created_at: stamp(7) },
      ],
    };
    await boot({ account });
    const first = await migrate();
    expect(first.code).toBe(0);
    const domain = [...api.store.domains.values()].find((d) => d.name === "acme.test");
    if (!domain) throw new Error("acme.test was not created");
    domain.status = "verified";
    domain.receiving = true;
    // Receiving is on already: the run does not ask for it again, and the inbox is made.
    const second = await migrate();
    expect(second.code).toBe(0);
    expect(inboxOf("a@acme.test")).toBeDefined();
    expect(api.bodies.filter((b) => b.operation === "PATCH /domains/{id}")).toEqual([]);
  });

  it("reports an inbox whose domain turns receiving on but creation is then refused", async () => {
    await boot({
      account: {
        ...emptyAccount(),
        domains: [{ domain_id: "d", domain: "acme.test", created_at: stamp(9) }],
        inboxes: [{ inbox_id: "a@acme.test", email: "a@acme.test", created_at: stamp(8) }],
      },
      api: {
        refuse: (operation) =>
          operation === "PATCH /domains/{id}"
            ? {
                status: 422,
                name: "validation_error",
                message: "Receiving needs a verified domain",
              }
            : undefined,
      },
    });
    await migrate();
    const domain = [...api.store.domains.values()].find((d) => d.name === "acme.test");
    if (!domain) throw new Error("acme.test was not created");
    domain.status = "verified";
    const result = await migrate();
    // Receiving stayed off, so BillionSend refuses the inbox, and the run records it.
    expect(result.code).toBe(3);
    expect(report().inboxes).toMatchObject([
      { source: "a@acme.test", target: "a@acme.test", status: "failed" },
    ]);
    expect(report().failures[0]).toMatchObject({ resource: "inboxes", key: "a@acme.test" });
  });

  it("leaves out what --only does not name: inboxes that do not exist yet are skipped, none of the lists is read", async () => {
    await boot({ account: sharedInboxAccount([mail("m1", "t1", "box@agentmail.to", "Hello", 3)]) });
    const result = await plan("--only", "messages");
    expect(result.code).toBe(0);
    expect(report().inboxes).toMatchObject([
      { source: "box@agentmail.to", status: "skipped", detail: "inboxes not selected" },
    ]);
    expect(report().messages).toEqual([]);
    expect(fake.requests.some((r) => r.path.startsWith("/v0/lists/"))).toBe(false);
    expect(fake.requests.some((r) => r.path.startsWith("/v0/domains"))).toBe(false);
  });

  it("creates an inbox with no safety rules when the lists are skipped, and reads no list", async () => {
    await boot({
      account: {
        ...sharedInboxAccount([]),
        lists: { org: [entry("receive", "allow", "partner.example")], inbox: {} },
      },
    });
    const result = await migrate("--skip", "lists,webhooks,messages");
    expect(result.code).toBe(0);
    expect(inboxOf("box@acme.billionsend.test")?.safety).toBeNull();
    expect(fake.requests.some((r) => r.path.startsWith("/v0/lists/"))).toBe(false);
    expect(fake.requests.some((r) => r.path.startsWith("/v0/webhooks"))).toBe(false);
  });

  it("reads only the domains for --only domains, and nothing at all of inboxes", async () => {
    await boot({
      account: {
        ...sharedInboxAccount([]),
        domains: [{ domain_id: "d", domain: "acme.test", created_at: stamp(9) }],
      },
    });
    const result = await migrate("--only", "domains");
    expect(result.code).toBe(0);
    expect(fake.requests.some((r) => r.path.startsWith("/v0/inboxes?"))).toBe(true); // the key probe
    expect(
      fake.requests.filter((r) => r.path.includes("ascending") && r.path.startsWith("/v0/inboxes")),
    ).toEqual([]);
    expect([...api.store.domains.values()].map((d) => d.name).sort()).toEqual([
      "acme.billionsend.test",
      "acme.test",
    ]);
    // An inbox is not planned, so it is not mentioned either.
    expect(report().inboxes).toEqual([]);
  });

  it("finds an inbox beyond the first page of BillionSend's own list", async () => {
    await boot({
      account: {
        ...emptyAccount(),
        inboxes: [
          { inbox_id: "bulk0@agentmail.to", email: "bulk0@agentmail.to", created_at: stamp(9) },
        ],
      },
    });
    // 101 inboxes held: the oldest comes on the second page, and it is the one AgentMail's inbox lands on.
    for (let i = 0; i <= 100; i++) {
      const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      const id = randomUUID();
      api.store.inboxes.set(id, {
        id,
        emailAddress: `bulk${i}@acme.billionsend.test`,
        name: `bulk${i}`,
        fromName: null,
        safety: null,
        domainId: "",
        shared: true,
        createdAt,
        messages: new Map(),
      });
    }
    const result = await plan();
    expect(result.code).toBe(0);
    expect(report().inboxes).toMatchObject([
      { source: "bulk0@agentmail.to", target: "bulk0@acme.billionsend.test", status: "exists" },
    ]);
    expect(api.bodies.filter((b) => b.operation === "GET /inboxes")).toHaveLength(2);
  });
});

describe("lists", SLOW, () => {
  it("refuses nothing it cannot say: a send block BillionSend refuses is a failure with its reason", async () => {
    await boot({
      account: {
        ...emptyAccount(),
        lists: {
          org: [entry("send", "block", "gmail.com"), entry("send", "block", "a@b.example")],
          inbox: {},
        },
      },
    });
    const result = await migrate();
    expect(result.code).toBe(3);
    expect(report().suppressions).toMatchObject({ emails: 1, domains: 1, status: "failed" });
    expect(report().suppressions?.detail).toContain("public mailbox provider");
    expect(report().failures).toMatchObject([{ resource: "lists", key: "send block" }]);
  });

  it("plans the send block list without writing it, and writes nothing for an account with none", async () => {
    await boot({
      account: {
        ...emptyAccount(),
        lists: { org: [entry("send", "block", "a@b.example")], inbox: {} },
      },
    });
    expect((await plan()).code).toBe(2);
    expect(report().suppressions).toMatchObject({ emails: 1, domains: 0, status: "planned" });
    expect(api.store.suppressions.size).toBe(0);

    const empty = await migrate("--only", "lists");
    expect(empty.code).toBe(0);
    expect(api.store.suppressions.size).toBe(1);
  });

  it("lists what has no equivalent with its entries (fifty at most), keeps read-only entries out, and drops what became an allowlist", async () => {
    const blocks = Array.from({ length: 51 }, (_, i) =>
      entry("receive", "block", `spam${i}@x.example`),
    );
    await boot({
      account: {
        ...sharedInboxAccount([]),
        inboxes: [
          { inbox_id: "box@agentmail.to", email: "box@agentmail.to", created_at: stamp(50) },
          {
            inbox_id: "gone@agentmail.to",
            email: "gone@agentmail.to",
            status: "deactivated",
            created_at: stamp(40),
          },
        ],
        lists: {
          org: [
            ...blocks,
            entry("receive", "block", "managed@x.example", { read_only: true }),
            entry("send", "allow", "friend@x.example"),
          ],
          inbox: {
            "box@agentmail.to": [
              entry("receive", "allow", "vip@x.example"),
              entry("reply", "allow", "talk@x.example"),
              entry("receive", "block", "own@x.example", { read_only: true }),
            ],
            "gone@agentmail.to": [entry("receive", "allow", "vip@x.example")],
          },
        },
      },
    });
    const result = await migrate();
    expect(result.code).toBe(0);
    const manual = report().manual;
    const block = manual.find((m) => m.title.startsWith("organization: receive block list"));
    expect(block?.title).toContain("51 entries");
    expect(block?.detail).toContain("spam49@x.example, …");
    expect(block?.detail).not.toContain("spam50@x.example");
    expect(block?.detail).not.toContain("managed@x.example");
    expect(manual.some((m) => m.title.startsWith("organization: send allow list, 1 entry"))).toBe(
      true,
    );
    // The inbox's receive allow list became its safety rule; its reply list has nowhere to go.
    expect(manual.some((m) => m.title.startsWith("box@agentmail.to: reply allow list"))).toBe(true);
    expect(manual.some((m) => m.title.startsWith("box@agentmail.to: receive allow"))).toBe(false);
    // A deactivated inbox was not created, so its allow list is listed for a person.
    expect(manual.some((m) => m.title.startsWith("gone@agentmail.to: receive allow list"))).toBe(
      true,
    );
    expect(inboxOf("box@acme.billionsend.test")?.safety).toEqual({
      accept_from: "allowlist",
      allowlist: ["vip@x.example"],
    });
    // Without an organization receive allow list, nothing says mail is held for review.
    expect(manual.some((m) => m.title.startsWith("Receive allow lists became"))).toBe(false);
  });
});

describe("webhooks", SLOW, () => {
  const hook = (id: string, extra: Partial<FakeAccount["webhooks"][number]> = {}) => ({
    webhook_id: id,
    url: `https://hooks.acme.test/${id}`,
    secret: "not-a-whsec-secret",
    enabled: true,
    created_at: stamp(30),
    ...extra,
  });

  it("records a webhook BillionSend refuses, and the plan's endpoint limit, without stopping", async () => {
    await boot({
      account: {
        ...emptyAccount(),
        webhooks: [
          hook("plain", { url: "http://hooks.acme.test/plain", created_at: stamp(30) }),
          hook("one", { created_at: stamp(29) }),
          hook("two", { created_at: stamp(28) }),
        ],
      },
      api: { plan: "free" },
    });
    const result = await migrate();
    expect(result.code).toBe(3);
    expect(report().webhooks.map((w) => [w.endpoint.split("/").pop(), w.status])).toEqual([
      ["plain", "failed"],
      ["one", "created"],
      ["two", "failed"],
    ]);
    expect(report().webhooks[0]?.detail).toContain("https URL");
    expect(report().webhooks[2]?.detail).toContain("webhook endpoints");
    expect(report().failures.map((f) => f.key)).toEqual([
      "http://hooks.acme.test/plain",
      "https://hooks.acme.test/two",
    ]);
  });

  it("says so when a webhook was created enabled but could not be switched off as it was", async () => {
    await boot({
      account: { ...emptyAccount(), webhooks: [hook("off", { enabled: false })] },
      api: {
        refuse: (operation) =>
          operation === "PATCH /webhooks/{id}"
            ? { status: 422, name: "validation_error", message: "status: cannot change" }
            : undefined,
      },
    });
    const result = await migrate();
    expect(result.code).toBe(3);
    expect(report().webhooks[0]).toMatchObject({ status: "failed" });
    expect(report().webhooks[0]?.detail).toContain("created but could not be disabled");
    expect(report().failures[0]?.message).toContain("disable it by hand");
    // It does exist, enabled: the report must not claim it was created disabled.
    expect([...api.store.webhooks.values()].map((w) => w.status)).toEqual(["enabled"]);
  });

  it("carries a valid secret to a webhook that was switched off, and mints none", async () => {
    const secret = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
    await boot({
      account: { ...emptyAccount(), webhooks: [hook("kept", { enabled: false, secret })] },
    });
    const result = await migrate();
    expect(result.code).toBe(0);
    expect(report().webhooks[0]).toMatchObject({
      status: "created",
      detail: "created disabled, as it was",
    });
    expect(result.stdout + result.stderr).not.toContain("New signing secret");
    expect([...api.store.webhooks.values()][0]).toMatchObject({ status: "disabled", secret });
  });

  it("names the inboxes a webhook covers that are not on BillionSend yet, and the pods it was limited to", async () => {
    await boot({
      account: {
        ...emptyAccount(),
        domains: [{ domain_id: "d", domain: "acme.test", created_at: stamp(40) }],
        inboxes: [
          {
            inbox_id: "box@agentmail.to",
            email: "box@agentmail.to",
            pod_id: "pod1",
            created_at: stamp(30),
          },
          {
            inbox_id: "late@acme.test",
            email: "late@acme.test",
            pod_id: "pod1",
            created_at: stamp(29),
          },
        ],
        webhooks: [
          hook("some", {
            inbox_ids: ["Box@agentmail.to", "late@acme.test"],
            event_types: ["message.received"],
          }),
          hook("pod", {
            pod_ids: ["pod1"],
            event_types: ["message.received"],
            created_at: stamp(20),
          }),
        ],
      },
    });
    const result = await migrate();
    expect(result.code).toBe(0);
    const titles = report().manual.map((m) => m.title);
    expect(titles).toContain(
      "Webhook https://hooks.acme.test/some covers inboxes that are not on BillionSend yet",
    );
    expect(titles).toContain("Webhook https://hooks.acme.test/pod was limited to pods");
    expect(titles).toContain(
      "Webhook https://hooks.acme.test/pod covers inboxes that are not on BillionSend yet",
    );
    const created = api.bodies
      .filter((b) => b.operation === "POST /webhooks")
      .map((b) => b.body) as {
      endpoint: string;
      inbox_ids: string[];
    }[];
    // Only the inbox that exists is in each filter; the other was left out and named for a person.
    expect(created.map((b) => b.inbox_ids.length)).toEqual([1, 1]);
  });

  it("plans a webhook it would create without creating it", async () => {
    await boot({ account: { ...emptyAccount(), webhooks: [hook("later")] } });
    const result = await plan();
    expect(result.code).toBe(2);
    expect(report().webhooks[0]).toMatchObject({ status: "planned" });
    expect(api.store.webhooks.size).toBe(0);
  });
});

describe("messages", SLOW, () => {
  it("counts a message that cannot be fetched as failed, and fetches it on the next run without importing the others again", async () => {
    await boot({
      account: sharedInboxAccount([
        mail("a1", "t1", "box@agentmail.to", "First", 9, { download: "missing" }),
        mail("a2", "t1", "box@agentmail.to", "Second", 8),
        mail("b1", "t2", "box@agentmail.to", "No link", 7, { download: "no-url" }),
        mail("c1", "t3", "box@agentmail.to", "Grew", 6, { download: "oversize" }),
      ]),
    });
    const first = await migrate();
    expect(first.code).toBe(3);
    expect(report().messages[0]).toMatchObject({
      total: 4,
      imported: 1,
      failed: 2,
      tooLarge: 1,
    });
    expect(report().failures.map((f) => [f.key, f.message])).toEqual([
      ["a1", "download answered 404"],
      ["b1", "no download URL"],
    ]);

    // The link works now: only the two that failed are fetched again.
    const downloads = () => fake.requests.filter((r) => r.path.endsWith("/raw")).length;
    const before = downloads();
    for (const m of fake.account.messages["box@agentmail.to"] ?? []) {
      if (m.id !== "c1") delete m.download;
    }
    const second = await migrate();
    expect(second.code).toBe(0);
    expect(downloads() - before).toBe(2);
    const subjects = [...(inboxOf("box@acme.billionsend.test")?.messages.values() ?? [])].map(
      (m) => /^Subject: (.*)$/m.exec(m.raw)?.[1],
    );
    expect(subjects.sort()).toEqual(["First", "No link", "Second"]);
    expect(report().messages[0]).toMatchObject({ imported: 2, failed: 0, pending: 0 });
  });

  it("tells what BillionSend refuses apart: too large and too old are final, a full plan stops the inbox, anything else is retried later", async () => {
    await boot({
      account: sharedInboxAccount([
        mail("ok1", "t1", "box@agentmail.to", "Fine", 9),
        mail("big", "t2", "box@agentmail.to", "TooBig", 8),
        mail("odd", "t3", "box@agentmail.to", "Odd", 7),
        mail("full", "t4", "box@agentmail.to", "Full", 6),
        mail("after", "t5", "box@agentmail.to", "After", 5),
      ]),
      api: {
        refuse: (operation, body) => {
          if (operation !== "POST /inboxes/{inbox_id}/messages/import") return undefined;
          const raw = String(body);
          if (raw.includes("Subject: TooBig"))
            return { status: 422, name: "message_too_large", message: "over the plan's size" };
          if (raw.includes("Subject: Odd"))
            return { status: 422, name: "validation_error", message: "cannot parse" };
          if (raw.includes("Subject: Full"))
            return {
              status: 403,
              name: "plan_limit_reached",
              message: "received-mail storage is full",
            };
          return undefined;
        },
      },
    });
    const first = await migrate();
    expect(first.code).toBe(3);
    expect(report().messages[0]).toMatchObject({
      total: 5,
      imported: 1,
      tooLarge: 1,
      failed: 2,
      pending: 0,
    });
    // After a full plan nothing is tried: the mail behind it is not sent to be refused the same way.
    expect(api.bodies.filter((b) => String(b.body).includes("Subject: After"))).toEqual([]);
    expect(report().failures.map((f) => f.key)).toEqual(["odd", "full"]);

    // What is final is not asked again; what failed, and what was never tried, is.
    const second = await migrate();
    expect(second.code).toBe(3);
    const sent = (subject: string) =>
      api.bodies.filter((b) => String(b.body).includes(`Subject: ${subject}`)).length;
    expect(sent("Fine")).toBe(1);
    expect(sent("TooBig")).toBe(1);
    expect(sent("Odd")).toBe(2);
    expect(sent("Full")).toBe(2);
  });

  it("imports a long thread and keeps its place as it goes", async () => {
    const messages = Array.from({ length: 30 }, (_, i) =>
      mail(`m${i}`, "t1", "box@agentmail.to", `Message ${i}`, 30 - i),
    );
    await boot({ account: sharedInboxAccount(messages) });
    const result = await migrate();
    expect(result.code).toBe(0);
    expect(report().messages[0]).toMatchObject({ total: 30, imported: 30, failed: 0, pending: 0 });
    const state = JSON.parse(
      readFileSync(join(migratePaths(cwd).dir, "agentmail-state.json"), "utf8"),
    ) as {
      threads: Record<string, string[]>;
    };
    expect(state.threads.t1).toHaveLength(30);
  });

  it("plans the messages it would import, counting what an earlier run already did", async () => {
    await boot({
      account: sharedInboxAccount([
        mail("a", "t1", "box@agentmail.to", "One", 9),
        mail("b", "t1", "box@agentmail.to", "Two", 8),
        mail("c", "t2", "box@agentmail.to", "Three", 7),
      ]),
    });
    await migrate("--only", "inboxes");
    writeFileSync(
      join(migratePaths(cwd).dir, "agentmail-state.json"),
      JSON.stringify({ version: 1, target: api.baseUrl, threads: { t1: ["a", "b"] } }),
    );
    const result = await plan();
    expect(result.code).toBe(2);
    expect(report().messages[0]).toMatchObject({ total: 3, imported: 0, pending: 1 });
  });

  it("starts over when its state file belongs to another BillionSend", async () => {
    await boot({ account: sharedInboxAccount([mail("a", "t1", "box@agentmail.to", "One", 9)]) });
    await migrate("--only", "inboxes");
    writeFileSync(
      join(migratePaths(cwd).dir, "agentmail-state.json"),
      JSON.stringify({ version: 1, target: "https://other.example", threads: { t1: ["a"] } }),
    );
    const result = await migrate();
    expect(result.code).toBe(0);
    expect(report().messages[0]).toMatchObject({ imported: 1 });
  });

  it("adds .billionsend/ to a .gitignore that does not list it, once", async () => {
    await boot({ account: sharedInboxAccount([mail("a", "t1", "box@agentmail.to", "One", 9)]) });
    writeFileSync(join(cwd, ".gitignore"), "node_modules\n");
    const first = await migrate();
    expect(first.stdout).toContain("Added .billionsend/ to .gitignore.");
    expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toBe("node_modules\n.billionsend/\n");
    const second = await migrate();
    expect(second.stdout).not.toContain("Added .billionsend/ to .gitignore.");
  });
});

describe("what a run says", SLOW, () => {
  const done = async () => {
    await boot({ account: sharedInboxAccount([mail("a", "t1", "box@agentmail.to", "One", 9)]) });
    await migrate();
  };

  it("has nothing to do once everything is there, and exits 0 for a plan too", async () => {
    await done();
    const writesBefore = api.bodies.filter((b) => b.operation.startsWith("POST")).length;
    const again = await migrate();
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("Nothing to do.");
    expect(api.bodies.filter((b) => b.operation.startsWith("POST")).length).toBe(writesBefore);
    expect((await plan()).code).toBe(0);
  });

  it("prints the outcome as JSON on stdout when asked, for a plan and for a run with nothing to do", async () => {
    await done();
    const nothing = await migrate("--json");
    expect(nothing.code).toBe(0);
    expect(nothing.stdout).not.toContain("Nothing to do.");
    expect(nothing.stderr).toContain("Nothing to do.");
    expect((JSON.parse(nothing.stdout) as Outcome).inboxes[0]).toMatchObject({ status: "exists" });
    const planned = await plan("--json");
    expect(planned.code).toBe(0);
    expect((JSON.parse(planned.stdout) as Outcome).version).toBe(1);
  });

  it("prints the outcome of a run that wrote something as JSON", async () => {
    await boot({ account: sharedInboxAccount([]) });
    const result = await migrate("--json");
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as Outcome).inboxes[0]).toMatchObject({ status: "created" });
  });

  it("writes nothing when the plan is declined at the prompt", async () => {
    await boot({ account: sharedInboxAccount([mail("a", "t1", "box@agentmail.to", "One", 9)]) });
    const result = await run(["migrate", "--from", "agentmail", "--rps", "100"], {
      tty: true,
      stdin: "n\n",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Apply this plan?");
    expect(result.stdout).toContain("Nothing applied.");
    expect(api.store.inboxes.size).toBe(0);
    expect(existsSync(join(migratePaths(cwd).dir, "agentmail-state.json"))).toBe(false);
  });

  it("applies the plan when it is accepted at the prompt, and writes the report where --report says", async () => {
    await boot({ account: sharedInboxAccount([]) });
    const file = join(cwd, "out", "agentmail.md");
    const result = await run(["migrate", "--from", "agentmail", "--rps", "100", "--report", file], {
      tty: true,
      stdin: "y\n",
    });
    expect(result.code).toBe(0);
    expect(inboxOf("box@acme.billionsend.test")).toBeDefined();
    expect(readFileSync(file, "utf8")).toContain("# AgentMail migration report");
    expect(result.stdout).toContain(`Report: ${file}`);
  });

  it("writes the plan as Markdown where --report says", async () => {
    await boot({ account: sharedInboxAccount([]) });
    const file = join(cwd, "plan.md");
    const result = await plan("--report", file);
    expect(result.code).toBe(2);
    expect(readFileSync(file, "utf8")).toContain("# AgentMail migration plan");
  });
});
