import { describe, expect, it } from "vitest";
import { effectiveEntries, webhookInboxFilter } from "../src/agentmail/map.js";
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
