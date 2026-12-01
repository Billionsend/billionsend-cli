import { describe, expect, it } from "vitest";
import {
  allowlistEntry,
  bareAddress,
  carriesSecret,
  effectiveEntries,
  isOutgoing,
  isRead,
  listName,
  mapWebhookEvents,
  placeInbox,
  splitAddress,
  suppressionsFrom,
  webhookInboxFilter,
} from "../src/agentmail/map.js";
import type { AmEntry } from "../src/agentmail/source.js";

const entry = (
  direction: AmEntry["direction"],
  list_type: AmEntry["list_type"],
  value: string,
): AmEntry => ({
  direction,
  list_type,
  entry: value,
  entry_type: value.includes("@") ? "email" : "domain",
});

describe("effectiveEntries", () => {
  const org = [entry("receive", "allow", "a@x.example"), entry("send", "block", "b@y.example")];

  it("overrides each list on its own: another list of the inbox never hides the organization's", () => {
    const inbox = [entry("reply", "block", "c@z.example")];
    expect(effectiveEntries(inbox, org, "receive", "allow").map((e) => e.entry)).toEqual([
      "a@x.example",
    ]);
  });

  it("takes the inbox's own entries of a list that has any", () => {
    const inbox = [entry("receive", "allow", "own@x.example")];
    expect(effectiveEntries(inbox, org, "receive", "allow").map((e) => e.entry)).toEqual([
      "own@x.example",
    ]);
  });

  it("leaves out read-only entries", () => {
    const readOnly = { ...entry("receive", "allow", "sys@x.example"), read_only: true };
    expect(effectiveEntries([], [readOnly], "receive", "allow")).toEqual([]);
  });
});

describe("webhookInboxFilter", () => {
  const ids = new Map([
    ["a@x.example", "id-a"],
    ["b@x.example", "id-b"],
  ]);
  const inboxes = [
    { inbox_id: "a@x.example", pod_id: "pod1" },
    { inbox_id: "b@x.example", pod_id: "pod2" },
    { inbox_id: "c@x.example", pod_id: "pod1" },
  ];

  it("is every inbox only when the webhook named neither inboxes nor pods", () => {
    expect(webhookInboxFilter({}, inboxes, ids)).toEqual({ ids: null, missing: [] });
  });

  it("limits a pod's webhook to the inboxes of that pod, never to the whole team", () => {
    expect(webhookInboxFilter({ pod_ids: ["pod2"] }, inboxes, ids)).toEqual({
      ids: ["id-b"],
      missing: [],
    });
  });

  it("joins named inboxes and pod members, and reports the ones not on BillionSend", () => {
    const filter = webhookInboxFilter(
      { inbox_ids: ["b@x.example"], pod_ids: ["pod1"] },
      inboxes,
      ids,
    );
    expect([...(filter.ids ?? [])].sort()).toEqual(["id-a", "id-b"]);
    expect(filter.missing).toEqual(["c@x.example"]);
  });

  it("resolves to nothing, not to every inbox, when a pod's inboxes are not there yet", () => {
    expect(webhookInboxFilter({ pod_ids: ["pod9"] }, inboxes, ids)).toEqual({
      ids: [],
      missing: [],
    });
  });
});

describe("addresses", () => {
  it("takes the address out of a display name, or a bare one as it is, lowercase", () => {
    expect(bareAddress("Ann <Ann@Customer.Example>")).toBe("ann@customer.example");
    expect(bareAddress("  Bob@Customer.Example ")).toBe("bob@customer.example");
    expect(bareAddress("")).toBe("");
  });

  it("splits at the last @ and refuses an address without a local part or a domain", () => {
    expect(splitAddress("Ann@Customer.Example")).toEqual({
      local: "ann",
      domain: "customer.example",
    });
    expect(splitAddress("a@b@c.example")).toEqual({ local: "a@b", domain: "c.example" });
    expect(splitAddress("no-at-sign")).toBeNull();
    expect(splitAddress("@nolocal.example")).toBeNull();
    expect(splitAddress("nodomain@")).toBeNull();
  });

  it("keeps the address on a domain the account added and moves any other to the shared domain", () => {
    const custom = new Set(["acme.test"]);
    expect(placeInbox("Support@Acme.Test", custom)).toEqual({
      kind: "custom",
      domain: "acme.test",
      local: "support",
    });
    expect(placeInbox("agent1@agentmail.to", custom)).toEqual({ kind: "shared", local: "agent1" });
    expect(placeInbox("not an address", custom)).toBeNull();
  });

  it("calls a message outgoing only when its From is the inbox's own address", () => {
    expect(isOutgoing("Acme Support <SUPPORT@acme.test>", "support@acme.test")).toBe(true);
    expect(isOutgoing("Ann <ann@customer.example>", "support@acme.test")).toBe(false);
  });

  it("reads a message as read unless it carries the unread label", () => {
    expect(isRead(["received"])).toBe(true);
    expect(isRead(["received", "unread"])).toBe(false);
  });

  it("writes a domain entry as *@domain and an address as it is, lowercase", () => {
    expect(allowlistEntry(entry("receive", "allow", "Partner.Example"))).toBe("*@partner.example");
    expect(allowlistEntry(entry("receive", "allow", "VIP@Friend.Example"))).toBe(
      "vip@friend.example",
    );
  });

  it("names a list by its direction and type", () => {
    expect(listName({ direction: "reply", list_type: "block" })).toBe("reply block");
  });
});

describe("mapWebhookEvents", () => {
  it("takes every mapped event for a webhook that named none, whether the field is absent or empty", () => {
    const all = mapWebhookEvents(undefined);
    expect(all.dropped).toEqual([]);
    expect(all.events).toEqual(expect.arrayContaining(["email.received", "email.opened"]));
    expect(new Set(all.events).size).toBe(all.events.length);
    expect(mapWebhookEvents([])).toEqual(all);
  });

  it("maps what has an equivalent once, and reports the rest as dropped", () => {
    expect(
      mapWebhookEvents(["message.received", "message.received", "calendar.event.created"]),
    ).toEqual({ events: ["email.received"], dropped: ["calendar.event.created"] });
  });

  it("leaves nothing to subscribe to when no event has an equivalent", () => {
    expect(mapWebhookEvents(["calendar.event.created"])).toEqual({
      events: [],
      dropped: ["calendar.event.created"],
    });
  });
});

describe("carriesSecret", () => {
  const secret = (bytes: number) => `whsec_${Buffer.alloc(bytes, 1).toString("base64")}`;

  it("carries a whsec_ secret of 24 to 64 bytes and mints for anything else", () => {
    expect(carriesSecret(secret(24))).toBe(true);
    expect(carriesSecret(secret(64))).toBe(true);
    expect(carriesSecret(secret(23))).toBe(false);
    expect(carriesSecret(secret(65))).toBe(false);
    expect(carriesSecret("not-a-whsec-secret")).toBe(false);
    expect(carriesSecret("whsec_")).toBe(false);
    expect(carriesSecret("whsec_not base64!")).toBe(false);
  });
});

describe("suppressionsFrom", () => {
  it("splits addresses from domains, lowercases and de-duplicates them, and leaves read-only entries out", () => {
    const plan = suppressionsFrom([
      entry("send", "block", "Nope@Blocked.Example"),
      entry("send", "block", "nope@blocked.example"),
      entry("send", "block", "Blocked.Example"),
      { ...entry("send", "block", "system@blocked.example"), read_only: true },
    ]);
    expect(plan).toEqual({ emails: ["nope@blocked.example"], domains: ["blocked.example"] });
  });

  it("is empty for an empty list", () => {
    expect(suppressionsFrom([])).toEqual({ emails: [], domains: [] });
  });
});

describe("webhookInboxFilter, further", () => {
  const ids = new Map([["a@x.example", "id-a"]]);

  it("is case-insensitive about the inboxes a webhook named, and ignores inboxes with no pod", () => {
    const filter = webhookInboxFilter(
      { inbox_ids: ["A@X.Example"], pod_ids: ["pod1"] },
      [{ inbox_id: "a@x.example" }, { inbox_id: "z@x.example", pod_id: "pod2" }],
      ids,
    );
    expect(filter).toEqual({ ids: ["id-a"], missing: [] });
  });
});
