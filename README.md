# @billionsend/cli

Moves an email account to [BillionSend](https://billionsend.com): contacts, segments, topics, properties, templates, webhooks, domains and suppressions. Reads from the source provider, writes to your BillionSend account, and is safe to run again — a second run right before cutover syncs what changed since the first. It also sends broadcasts and emails from your terminal with a BillionSend API key (see [Sending](#sending)). The documentation page is <https://billionsend.com/docs/cli>.

```sh
npx @billionsend/cli migrate --from resend                    # interactive: connect, choose, plan, confirm, apply, summary
npx @billionsend/cli migrate plan --from resend --out plan.json   # read-only; exit 0 nothing to do, 2 changes, 1 error
npx @billionsend/cli migrate apply plan.json --yes
npx @billionsend/cli migrate status
npx @billionsend/cli migrate rollback                         # deletes only what the tool created
npx @billionsend/cli broadcasts send --help                   # sending: broadcasts, emails, segments, contact imports
```

AgentMail has its own run, `migrate --from agentmail` (see [Moving from AgentMail](#moving-from-agentmail)).

Node 18 or newer; no dependencies. Install once with `npm install -g @billionsend/cli`, then run `billionsend`.

## What moves

| Resource                     | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Contacts                     | Upserted by email through the batch endpoint; `unsubscribed` and topic opt-outs are preserved, never re-subscribed. Resend's `unsubscribed` is global, so it lands as BillionSend's team-wide `unsubscribed: true`; no per-domain unsubscribe is created. Topic subscriptions and properties follow in two per-contact passes that run after everything else, so the account is sendable before they finish. The batch endpoint answers created, updated or skipped but never whether a matched contact changed, so the summary reports those as `matched existing`, not as updated or unchanged.                                                                                                                                                                                                                                                                                                                              |
| Segments, topics, properties | Matched by name / name / key: created when missing, updated when different, left alone when equal. Segment memberships follow the contacts. BillionSend property keys ignore case, Resend's do not: when Resend has both `plan` and `PLAN`, only the first is created, the other is listed as a manual note, and the report counts the contacts whose value for it was not written. A key that differs only in case from one already on BillionSend is the same property, and values are written under the spelling it has.                                                                                                                                                                                                                                                                                                                                                                                                    |
| Templates                    | Name, alias, subject, html, text, default from, reply-to and variables (up to 50 reply-to addresses and 50 variables; what does not fit is listed as a manual note).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Webhooks                     | Endpoint and events. Signing secrets are copied so receivers keep verifying (`--fresh-webhook-secrets` mints new ones, shown once). Events BillionSend also emits carry over (`email.*`, `contact.created`, `contact.updated`, `contact.deleted`, `contact.topics.updated`, `suppression.added`, `suppression.removed`, `domain.created`, `domain.updated`, `domain.deleted`, `topic.created`, `topic.updated`, `topic.deleted` and `inbox.*`); the rest are dropped per webhook and listed.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Suppressions                 | Bounces, complaints and manual entries, with their origin.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Domains                      | Created with return path and tracking settings, in your team's default sending region (the CLI sends no region, and the Resend region does not carry over). The return path is always set explicitly and is never the label the domain has on Resend (`send` unless Resend names another): BillionSend gets `bounce`, or `bounces` when Resend's is already `bounce`, so the bounce MX record on Resend's side is not touched and both providers run in parallel until cutover; the plan and the report state both labels. BillionSend fixes the label at creation (changing it later means deleting the domain and creating it again). A domain that already exists on BillionSend is left as it is. DNS records must be added again (DKIM keys are per provider); the report prints a copy-ready table. Both providers can stay verified side by side. Resend has no unsubscribe subdomain or page, so those are left unset. |
| Broadcasts                   | Drafts and scheduled ones import as drafts; sent ones are skipped unless `--include-sent`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| API keys                     | Not recreated (the source only exposes names); the report lists them as a to-do.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Audiences (deprecated in Resend) are skipped — segments cover them.

## Sending

The same `BILLIONSEND_API_KEY` sends from the command line, with no source account (the key can come from `--key-stdin` instead, and the API URL from `--to-url` or `BILLIONSEND_BASE_URL`; default `https://api.billionsend.com`). A broadcast goes to a segment, and to a topic's subscribers only when `--topic` is given; segments and topics are named by name or id.

```bash
export BILLIONSEND_API_KEY=bs_...

# Test first: the same broadcast, to these addresses only
billionsend broadcasts send --from "Leo <leo@mail.example.com>" --subject "Black Friday" \
  --html-file black-friday.html --segment Customers --topic Newsletter \
  --test you@example.com,colleague@example.com --yes

# Then the real send: shows the segment's contact count and asks before sending (--yes skips the question)
billionsend broadcasts send --from "Leo <leo@mail.example.com>" --subject "Black Friday" \
  --html-file black-friday.html --segment Customers --topic Newsletter --wait

billionsend broadcasts list                                               # newest first, with ids
billionsend broadcasts get <id>
billionsend broadcasts recipients <id> --type opened --all > opened.csv   # or --format json
billionsend segments create --name "Black Friday last call"
billionsend segments get "Black Friday last call"                         # its contact count
billionsend contacts import --file buyers.csv --segment "Black Friday last call"
billionsend emails send --from "Leo <leo@mail.example.com>" --to you@example.com --subject "Hi" --text-file hi.txt --yes
```

`--test` puts the test addresses in a segment named "CLI test recipients" that holds exactly them (contacts that do not exist yet are created; an existing contact's name, topics and unsubscribe state are left as they are) and sends the broadcast there with `[TEST]` before the subject, so a test goes through the real broadcast path: merge tags such as `{{{FIRST_NAME|there}}}` are filled per recipient and the unsubscribe link is the recipient's own. Without a terminal, sending needs `--yes`. `--wait` follows the broadcast until it is sent, failed or canceled, for 30 minutes unless `--wait-timeout <minutes>` says otherwise; a small broadcast reads as sent within about five minutes of its last email, and a first send to contacts the team never mailed is released in steps over about an hour, so give that one `--wait-timeout 90` or more. `contacts import` uploads a CSV (a header row with an email column, at most 20 MiB), follows the import to its end and prints the counts; contacts who unsubscribed stay unsubscribed, and it exits 3 when some rows failed. Contacts the team already has are updated from the file and join `--segment` (a column the file lacks keeps its value); `--on-conflict skip` leaves them out entirely, segment included. By default a contact who got 8 or more of your broadcasts and automation emails with no open or click for 120 days gets a short "still want these?" email instead of the broadcast (only where the sending domain tracks opens or clicks); `--no-dormant-check` sends the content to everyone, and `--include-dormant` also reaches contacts who never answered that email. `broadcasts list` shows each broadcast's id, time, status and name, newest first. `broadcasts recipients` lists who was sent, delivered, opened, clicked, bounced, complained, unsubscribed or suppressed, as CSV or JSON, one page of 100 or every page with `--all`. `emails send` sends one email (`--to` repeatable, `--html-file` or `--text-file`) and asks first unless `--yes`; with `--idempotency-key <key>` a retry sends once. `broadcasts send` also takes `--name`, `--preview-text` and `--reply-to`. `--json` writes JSON on stdout. Exit codes for these commands: 0 done, 1 refused or failed (a broadcast that failed or was still running when `--wait` gave up included), 3 `contacts import` finished with some rows failed. `billionsend broadcasts --help` lists every option.

## Environment

| Variable               | Meaning                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `RESEND_API_KEY`       | Source key (full access; the tool only ever reads). Alternatives: `--from-key-stdin`, or a masked prompt in a terminal.  |
| `AGENTMAIL_API_KEY`    | Source key for `--from agentmail` (the tool only ever reads). Same alternatives.                                         |
| `AGENTMAIL_BASE_URL`   | AgentMail API URL; `https://api.agentmail.eu` for the EU region. Unset, `https://api.agentmail.to`.                      |
| `BILLIONSEND_API_KEY`  | BillionSend key (full access). Alternatives: `--to-key-stdin`, or a masked prompt; the send commands take `--key-stdin`. |
| `BILLIONSEND_BASE_URL` | BillionSend API URL. Same as `--to-url`. Unset, the target is `https://api.billionsend.com`, like the SDKs.              |
| `NO_COLOR`             | Disables ANSI colors.                                                                                                    |
| `FORCE_COLOR`          | Colors even when piped, same as `--color always`.                                                                        |
| `DO_NOT_TRACK`         | Honored as a no-op: the tool sends no telemetry, never phones home and never checks for updates.                         |

## Flags

`billionsend --help` lists every flag. The ones that change what happens:

- `--only a,b` / `--skip a,b` — resource names: `domains, properties, topics, segments, contacts, enrichment, broadcasts, templates, webhooks, suppressions, api-keys`. `enrichment` is the per-contact pass (topic subscriptions, then properties) that runs last.
- `--segment name|id` — only these Resend segments (repeat the flag or separate with commas): the segments themselves, their members (read from each segment's own member list) and those members' enrichment. A name or id that does not exist stops the run with exit 1 and lists the segments on the account. Broadcasts sent to a segment outside the selection are skipped. The plan and the report name the scope.
- `--rps N` — requests per second against the source (default 8). Resend's team limit is 10, shared with your production sending; the CLI prints the limit it detects and warns above it. Go past 10 (up to 100) only after Resend raised your limit.
- `--on-conflict upsert|skip|error` — contacts that already exist on the target (default `upsert`).
- `--include-sent`, `--fresh-webhook-secrets`, `--fresh` (ignore the state file).
- `--yes`, `--non-interactive` (automatic when stdin is not a terminal), `--json` (JSON on stdout, progress on stderr), `--verbose`, `--color auto|always|never` (`--no-color` = `never`).

`migrate plan --out plan.json` records the options that decide the plan's content (`--only`, `--skip`, `--segment`, `--on-conflict`, `--include-sent`, `--fresh-webhook-secrets`). `migrate apply plan.json` follows them: leave those flags out, or give the same values; a flag that disagrees with the file stops the run with an error. If the plan built from the file's options still differs from the file, the source or your BillionSend account changed since it was made, and the message names the items that differ. `--report <file>` writes the Markdown report there; with `migrate plan` it writes the plan as a Markdown report. Before any write the plan reads your BillionSend plan's limits (`GET /usage`) and says what does not fit, for example that more domains are to be created than the plan allows, and estimates the time. It also looks up the source's contacts on BillionSend by address (one request per 1,000) and lists the ones that are new apart from the ones already there. Whatever the run does, an opt-in is never written over an opt-out the contact made on BillionSend.

Exit codes: 0 ok · 1 error · 2 plan has changes (`plan` only) · 3 partial, some items failed (details in the report).

## Files

`.billionsend/migrate-state.json` (every id created, resume cursors, the plan hash) and `.billionsend/migrate-report.{json,md}` are written next to where you run the tool, mode 0600. `.billionsend/` is appended to `.gitignore` when one exists there. No file ever contains a key.

## Moving from AgentMail

```sh
npx @billionsend/cli migrate plan --from agentmail     # read-only; exit 0 nothing left to do, 2 there is work, 1 error
npx @billionsend/cli migrate --from agentmail          # plan, confirm, apply, report
```

AgentMail has no plan file, state to roll back or resume cursor: every step is safe to repeat, so a second run continues and `migrate apply`, `status` and `rollback` refuse `--from agentmail`. `--only` and `--skip` take `domains`, `inboxes`, `lists`, `webhooks` and `messages`; `--report <file>` sets where the Markdown report goes (default `.billionsend/agentmail-report.md`, with its JSON beside it).

| AgentMail | BillionSend                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Domains   | Added with their DNS records, which the report lists. An inbox on a domain waits for the domain to verify; run the command again after the records are in, and it turns receiving on and creates the inbox.                                                                                                                                                                                                                                                                                                            |
| Inboxes   | An inbox on your own domain keeps its address. One on AgentMail's own domain gets the same name on your shared inbox address; the report maps old to new. A display name becomes the from name. A deactivated inbox is not created. A name BillionSend reserves, or one in use, fails and is listed.                                                                                                                                                                                                                   |
| Lists     | A receive allow list becomes the inbox's allowlist (mail from anyone else is held for review). The organization's send block list becomes manual suppressions. Receive block, reply and send allow lists, and an inbox's own send block list, have no equivalent and are listed with their entries.                                                                                                                                                                                                                    |
| Webhooks  | URL, enabled state and inbox filter; `message.received` is `email.received`, `message.sent` / `delivered` / `bounced` / `complained` / `opened` are the `email.*` events of the same name, `message.rejected` is `email.failed`, `domain.verified` is `domain.updated`. Spam, blocked, security and calendar events have none. A `whsec_` signing secret is carried over; any other is replaced by a new one, printed once and never written to a file.                                                                |
| Messages  | Received mail only, through `POST /inboxes/{inbox_id}/messages/import`: raw bytes with the original time, the AgentMail thread id and the read state (no `unread` label means read). Mail the inbox sent, a message past the plan's received-mail retention window and one over 25 MiB are counted and left out. Imported mail spends no receiving allowance and announces nothing. BillionSend answers `duplicate` to bytes an inbox holds, so a lost `.billionsend/agentmail-state.json` costs time, not duplicates. |

The report also has the steps to switch a domain's MX records without losing mail, and a table of AgentMail SDK calls with the BillionSend calls that replace them. Not migrated: drafts, custom labels, signatures, pods (BillionSend has pods of its own: create one per tenant with `pods.create`, then pass `pod_id` when you create the inboxes, domains and keys), calendars (every BillionSend inbox has one) and API keys. AgentMail is only read, and its signed download URLs never get its API key.

## Security

Your Resend key never leaves your machine — the tool only ever contacts `api.resend.com` and your BillionSend API. Against Resend it sends GET requests only, to documented endpoints. Keys live in memory for the duration of the run: they are never written to a file and are redacted from every log line. There is no telemetry, no update check, no third party.

## Re-running and rolling back

Every run is a diff: properties, topics, segments, domains, templates and webhooks are updated when they differ and left alone when they match. Contacts are upserted; the API does not say whether a matched contact changed, so the summary counts them as `matched existing`. Run `billionsend migrate --from resend` again right before cutover to sync the contacts that arrived in between.

A `429` is waited out on every request, as long as `Retry-After` asks (seconds or an HTTP date) up to 60 seconds; a longer wait is an error. A `5xx`, a timeout or a lost connection is tried again only for reads and deletes; a write (create, update, batch) is sent once, because it may have gone through, and a failure is recorded in the summary: run the command again and it continues from where it stopped.

`billionsend migrate rollback` deletes only the ids the tool created (never rows it merely updated), in reverse dependency order, after showing the list and asking for confirmation. Bounce and complaint suppressions are permanent on BillionSend: rollback leaves the ones it added in place and says so.

## Development

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm build && pnpm test
```

The tests never reach a real account. The source side is a fake account (`test/helpers/fake-resend.ts`); the BillionSend side is a contract API (`test/helpers/contract-api.ts`): an in-memory API that checks every request the CLI sends and every answer it gives against the published OpenAPI document, kept in `openapi/api.openapi.json`. The snapshot holds every operation of the API; the CLI calls only the ones for the resources it moves and for sending, so a new operation in the API changes nothing here until the CLI uses it. A request to an undocumented path or with an undocumented parameter, a body off its schema, or an answer the document does not describe fails the test that caused it.

`pnpm openapi:sync` refreshes the snapshot from https://billionsend.com/docs/api.openapi.json (`-- --from <file|url>` takes another source, `-- --check` only compares); run the tests after it, and what fails is what the CLI has to follow. CI compares the snapshot with the published document on every push and pull request and every day.

## Releasing

Publishing is manual; nothing is published on push.

1. Set `version` in `package.json`, commit, then tag and push: `git tag v<version> && git push origin main v<version>`.
2. Once: on npmjs.com, `@billionsend/cli` → Settings → Trusted Publisher → GitHub Actions, repository `billionsend/billionsend-cli`, workflow `release.yml`.
3. Each version: Actions → `release` → Run workflow, on the version tag. The workflow refuses a branch or a tag that differs from `package.json`, runs every check, and publishes with npm Trusted Publishing (no token stored).

## License

MIT

---

Resend is a trademark of Plus Five Five, Inc. BillionSend is not affiliated with or endorsed by Resend.
