/*
 * The AgentMail SDK calls (Python and TypeScript share their names; Python writes
 * them in snake_case) and the BillionSend SDK calls that do the same job.
 * BillionSend's methods are named after the API's operationIds
 * (`inboxes.threads.emails.list`); no compatibility layer for AgentMail's own
 * API exists, so the calls are rewritten, not aliased.
 */

export interface SdkRow {
  agentmail: string;
  billionsend: string;
  note: string;
}

export const SDK_ROWS: readonly SdkRow[] = [
  {
    agentmail: "inboxes.create(username, domain, display_name)",
    billionsend: "inboxes.create(username, domain_id, from_name)",
    note: "On the shared inbox domain leave domain_id out; on your own domain pass its domain_id or email_address. There is no client_id: look the address up with inboxes.list before creating.",
  },
  {
    agentmail: "inboxes.get / list / update / delete",
    billionsend: "inboxes.get / list / update / delete",
    note: "Same names. display_name is from_name; an inbox's id is a UUID (the address works wherever an inbox id does).",
  },
  {
    agentmail: "inboxes.messages.send(inbox_id, to, subject, text, html, labels)",
    billionsend: "inboxes.send(inbox_id, to, subject, text, html)",
    note: "Sends from the inbox under its send policy; a send the policy holds becomes a draft a person approves. No labels on a send.",
  },
  {
    agentmail: "inboxes.messages.reply / forward",
    billionsend: "inboxes.threads.emails.reply / inboxes.threads.emails.forward",
    note: "Addressed by inbox_id, thread_id and email_id.",
  },
  {
    agentmail: "inboxes.messages.list / get",
    billionsend: "inboxes.threads.emails.list / get, or emails.receiving.list(inbox_id=...) / get",
    note: "Mail is grouped in threads per inbox; emails.receiving lists the received mail of a whole inbox or team.",
  },
  {
    agentmail: "inboxes.messages.update(add_labels, remove_labels)  (read / unread)",
    billionsend: "inboxes.threads.update(read=...)",
    note: "Read state is a flag on the thread, not a label. Labels belong to threads: create one with inboxes.labels.create, then inboxes.threads.labels.add / set / remove.",
  },
  {
    agentmail: "inboxes.messages.get_attachment",
    billionsend: "emails.receiving.attachments.list / get / text",
    note: "text returns the words read out of a PDF, Word or Excel attachment.",
  },
  {
    agentmail: "threads.list / get  and  inboxes.threads.list / get / update / delete",
    billionsend: "inboxes.threads.list / get / update / delete",
    note: "Threads are always inside one inbox: loop over inboxes.list for an account-wide view.",
  },
  {
    agentmail: "threads.search / inboxes.threads.search / inboxes.messages.search",
    billionsend: "inboxes.threads.search(inbox_id, query=...)",
    note: "Words must each appear in the subject, sender, recipients, text or attachment text.",
  },
  {
    agentmail: "inboxes.drafts.create / get / list / update / delete / send",
    billionsend: "inboxes.drafts.create / get / list / update / delete / send",
    note: "Same names. A held send waits as a draft until inboxes.drafts.send (a person) or inboxes.drafts.reject.",
  },
  {
    agentmail: "lists.* and inboxes.lists.*  (receive / send / reply, allow / block)",
    billionsend:
      "inboxes.safety.update(accept_from='allowlist', allowlist=[...]); suppressions.batch.add",
    note: "A receive allow list is an inbox's allowlist (mail from anyone else is held for review, not dropped). A send block list is a suppression, which holds for the whole team. Receive block, reply and send allow lists have no equivalent.",
  },
  {
    agentmail: "webhooks.create(url, event_types, inbox_ids)",
    billionsend: "webhooks.create(endpoint, events, inbox_ids)",
    note: "message.received is email.received, message.sent / delivered / bounced / complained are email.sent / delivered / bounced / complained, message.rejected is email.failed, message.opened is email.opened, domain.verified is domain.updated. Spam, blocked, security and calendar events have no equivalent. Verify signatures as Standard Webhooks.",
  },
  {
    agentmail: "domains.create / get / list / delete / verify  (get_zone_file)",
    billionsend: "domains.create / get / list / delete / verify",
    note: "The DNS records to publish are in `records` on domains.get. Turn receiving on with domains.update(capabilities={'receiving': 'enabled'}) once the domain is verified.",
  },
  {
    agentmail: "WebSocket client (wss://ws.agentmail.to/v0)",
    billionsend: "inboxes.events.stream / inboxes.events.streamInbox",
    note: "Server-sent events: resume with Last-Event-ID, up to 24 hours back.",
  },
  {
    agentmail: "pods.*",
    billionsend: "pods.create / list / get / update / delete, pods.usage.get",
    note: "A pod holds a tenant's inboxes, domains, webhooks and keys; pass pod_id when you create them. The migration does not create pods: create one per tenant first.",
  },
  {
    agentmail: "calendars",
    billionsend: "inboxes.calendar.*",
    note: "Every inbox has one calendar: create events, read the agenda and answer invitations. Events are not migrated.",
  },
  {
    agentmail: "apps, inbox API keys",
    billionsend: "apiKeys.create (key held to one inbox)",
    note: "Create API keys in the dashboard or with apiKeys.create; a key can be held to one inbox, one domain or one pod.",
  },
];
