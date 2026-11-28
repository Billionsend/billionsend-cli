import { parseArgs } from "node:util";
import { AGENTMAIL_RESOURCES, type AgentMailResource } from "./agentmail/resources.js";
import { CLOUD_API_URL, TRADEMARK_NOTICE, VERSION } from "./meta.js";
import { PROVIDERS, type ProviderId, RESOURCES, type Resource } from "./model.js";
import { providers } from "./providers/index.js";
import { sendHelpText } from "./send.js";
import { COLOR_MODES, type ColorMode } from "./theme.js";
import { stripTrailingSlashes } from "./utils.js";

export type Command = "migrate" | "plan" | "apply" | "status" | "rollback" | "help" | "version";

/** Where a migration can start: the Resend pipeline (plan files, rollback) or the AgentMail one. */
export type SourceId = ProviderId | "agentmail";
const SOURCES: readonly SourceId[] = [...PROVIDERS, "agentmail"];

export type KeySource = "env" | "flag" | "stdin" | "prompt";

/** Where a key comes from; `value` is set for env/flag, read later for stdin/prompt. */
export interface KeyInput {
  source: KeySource;
  value: string | null;
}

/** Mirrors the API's `on_conflict` for POST /contacts/batch. */
export type OnConflict = "upsert" | "skip" | "error";

/** The options that decide what a plan contains; a plan file records them and `apply` follows them. */
export const PLAN_OPTIONS = [
  "only",
  "skip",
  "segment",
  "on-conflict",
  "include-sent",
  "fresh-webhook-secrets",
] as const;
export type PlanOption = (typeof PLAN_OPTIONS)[number];

export interface Config {
  command: Command;
  /** `migrate apply <file>` */
  planFile: string | null;
  from: SourceId | null;
  fromKey: KeyInput;
  toKey: KeyInput;
  /** Trailing slash stripped; The default API URL unless --to-url / BILLIONSEND_BASE_URL says otherwise. */
  toUrl: string;
  rps: number;
  /** --rps was passed: the limit detected on connect then never changes the rate. */
  rpsGiven: boolean;
  only: Resource[] | null;
  skip: Resource[];
  /** --only / --skip of an AgentMail migration, in its own vocabulary (the Resend lists are empty then). */
  agentmailOnly: AgentMailResource[] | null;
  agentmailSkip: AgentMailResource[];
  /** --segment: Resend segments (names or ids) to migrate; empty = the whole account. */
  segment: string[];
  /** Which of PLAN_OPTIONS the command line set itself (a default is not given). */
  given: ReadonlySet<PlanOption>;
  onConflict: OnConflict;
  yes: boolean;
  nonInteractive: boolean;
  json: boolean;
  out: string | null;
  report: string | null;
  color: ColorMode;
  verbose: boolean;
  freshWebhookSecrets: boolean;
  includeSent: boolean;
  fresh: boolean;
  /** Printed to stderr before anything runs (e.g. a key passed on the command line). */
  warnings: string[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const DEFAULT_RPS = 8;
/** Resend's default team limit; shared with the account's production sending. */
export const MAX_RPS = 10;
/** Above 10, --rps is only useful after the provider raised the limit; the ceiling catches typos. */
export const RPS_CEILING = 100;
/** Requests per second left to production sending when a raised limit is detected and --rps was not given. */
export const RPS_HEADROOM = 2;

export const TARGET_KEY_ENV = "BILLIONSEND_API_KEY";
export const TARGET_URL_ENV = "BILLIONSEND_BASE_URL";

/** RESEND_API_KEY for `resend`, AGENTMAIL_API_KEY for `agentmail`. */
export const sourceKeyEnv = (provider: SourceId): string => `${provider.toUpperCase()}_API_KEY`;

/** The brand's own spelling. */
export const sourceLabel = (source: SourceId): string =>
  source === "agentmail" ? "AgentMail" : providers[source].label;

const OPTIONS = {
  from: { type: "string" },
  "from-key": { type: "string" },
  "from-key-stdin": { type: "boolean" },
  "to-url": { type: "string" },
  "to-key": { type: "string" },
  "to-key-stdin": { type: "boolean" },
  rps: { type: "string" },
  only: { type: "string" },
  skip: { type: "string" },
  segment: { type: "string", multiple: true },
  "on-conflict": { type: "string" },
  yes: { type: "boolean", short: "y" },
  "non-interactive": { type: "boolean" },
  json: { type: "boolean" },
  out: { type: "string" },
  report: { type: "string" },
  color: { type: "string" },
  "no-color": { type: "boolean" },
  verbose: { type: "boolean", short: "v" },
  "fresh-webhook-secrets": { type: "boolean" },
  "include-sent": { type: "boolean" },
  fresh: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
} as const;

const SUBCOMMANDS = ["plan", "apply", "status", "rollback"] as const;
const GRAMMAR =
  "billionsend migrate --from resend | migrate plan | migrate apply [plan.json] | migrate status | migrate rollback";

function resourceList<R extends string>(
  flag: string,
  value: string | undefined,
  known: readonly R[],
): R[] | null {
  if (value === undefined) return null;
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  for (const name of names) {
    if (!(known as readonly string[]).includes(name)) {
      throw new ConfigError(`Unknown resource \`${name}\` in ${flag}. Known: ${known.join(", ")}`);
    }
  }
  return names as R[];
}

/** `--segment a --segment "b,c"` → [a, b, c]; names with a comma can be given by id. */
function segmentList(value: string[] | undefined): string[] {
  const names = (value ?? []).flatMap((entry) => entry.split(",")).map((name) => name.trim());
  if (names.includes("")) {
    throw new ConfigError("--segment needs a segment name or id (an empty value was given).");
  }
  return [...new Set(names)];
}

function keyInput(
  envName: string,
  env: NodeJS.ProcessEnv,
  stdinFlag: boolean,
  flagValue: string | undefined,
  flagName: string,
  warnings: string[],
): KeyInput {
  if (stdinFlag && flagValue !== undefined) {
    throw new ConfigError(`Pass either ${flagName} or ${flagName}-stdin, not both.`);
  }
  // A key pasted or exported with a line break or spaces around it is the key without them.
  const fromEnv = env[envName]?.trim();
  if (fromEnv !== undefined && fromEnv !== "") return { source: "env", value: fromEnv };
  if (stdinFlag) return { source: "stdin", value: null };
  if (flagValue !== undefined) {
    warnings.push(
      `${flagName} is visible to other users in process lists; prefer ${envName} or ${flagName}-stdin.`,
    );
    return { source: "flag", value: flagValue.trim() };
  }
  return { source: "prompt", value: null };
}

function apiUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`Not a URL: ${value}. Expected e.g. ${CLOUD_API_URL}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ConfigError(`The BillionSend API URL must be http(s): ${value}`);
  }
  return stripTrailingSlashes(value);
}

/**
 * Flags + environment → Config, or a ConfigError naming exactly what to set.
 * Pure: reads nothing but its arguments, so the same argv is decidable in tests.
 */
export function parseConfig(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  stdinIsTTY: boolean = process.stdin.isTTY === true,
): Config {
  let values: ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: OPTIONS,
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    const reason = (error as Error).message.split(". ")[0] ?? "Bad arguments";
    throw new ConfigError(`${reason}. See billionsend --help`);
  }

  if (values.version === true) return minimal("version");
  if (values.help === true || positionals.length === 0) return minimal("help");

  const [top, sub, file, ...rest] = positionals;
  if (top !== "migrate") {
    throw new ConfigError(`Unknown command \`${top}\`. Usage: ${GRAMMAR}`);
  }
  if (sub !== undefined && !(SUBCOMMANDS as readonly string[]).includes(sub)) {
    throw new ConfigError(`Unknown command \`migrate ${sub}\`. Usage: ${GRAMMAR}`);
  }
  const command: Command = (sub as Command | undefined) ?? "migrate";
  if (file !== undefined && command !== "apply") {
    throw new ConfigError(`Unexpected argument \`${file}\`. Usage: ${GRAMMAR}`);
  }
  if (rest.length > 0) {
    throw new ConfigError(`Unexpected argument \`${rest[0]}\`. Usage: ${GRAMMAR}`);
  }
  const planFile = file ?? null;

  const warnings: string[] = [];
  const json = values.json === true;
  const nonInteractive = values["non-interactive"] === true || json || !stdinIsTTY;

  let from: SourceId | null = null;
  if (values.from !== undefined) {
    if (!(SOURCES as readonly string[]).includes(values.from)) {
      throw new ConfigError(
        `Unknown provider \`${values.from}\`. Supported: ${SOURCES.join(", ")}`,
      );
    }
    from = values.from as SourceId;
  }
  const needsSource = command === "migrate" || command === "plan" || command === "apply";
  if (needsSource && from === null && planFile === null) {
    throw new ConfigError(
      `Missing --from <provider>. Supported: ${SOURCES.join(", ")}: billionsend migrate${sub === undefined ? "" : ` ${sub}`} --from resend`,
    );
  }
  if (from === "agentmail") {
    // Every step of the AgentMail migration is safe to repeat, so it has no plan file, state to roll back or resume cursor.
    if (command !== "migrate" && command !== "plan") {
      throw new ConfigError(
        `\`migrate ${command}\` is for Resend. An AgentMail migration is \`migrate --from agentmail\` or \`migrate plan --from agentmail\`; run it again to continue.`,
      );
    }
    for (const flag of [
      "segment",
      "on-conflict",
      "include-sent",
      "fresh-webhook-secrets",
      "fresh",
      "out",
    ] as const) {
      if (values[flag] !== undefined) {
        throw new ConfigError(`--${flag} applies to a Resend migration only.`);
      }
    }
  }

  const fromKey = keyInput(
    sourceKeyEnv(from ?? "resend"),
    env,
    values["from-key-stdin"] === true,
    values["from-key"],
    "--from-key",
    warnings,
  );
  const toKey = keyInput(
    TARGET_KEY_ENV,
    env,
    values["to-key-stdin"] === true,
    values["to-key"],
    "--to-key",
    warnings,
  );
  const toUrlRaw = values["to-url"] ?? env[TARGET_URL_ENV];
  const toUrl = toUrlRaw === undefined || toUrlRaw === "" ? CLOUD_API_URL : apiUrl(toUrlRaw);

  const needsTarget = needsSource || command === "rollback";
  if (nonInteractive && needsTarget) {
    if (needsSource && fromKey.source === "prompt") {
      throw new ConfigError(
        `Missing ${sourceLabel(from ?? "resend")} API key. Set ${sourceKeyEnv(from ?? "resend")} or pass --from-key-stdin (non-interactive mode never prompts).`,
      );
    }
    if (toKey.source === "prompt") {
      throw new ConfigError(
        `Missing BillionSend API key. Set ${TARGET_KEY_ENV} or pass --to-key-stdin (non-interactive mode never prompts).`,
      );
    }
    // Decided here, before any network call: the confirmation would only come after the whole source is read.
    if (command !== "plan" && values.yes !== true) {
      throw new ConfigError(
        "migrate/apply/rollback need --yes in non-interactive mode (or run `migrate plan` to only read).",
      );
    }
  }

  let rps = DEFAULT_RPS;
  const rpsGiven = values.rps !== undefined;
  if (values.rps !== undefined) {
    rps = Number(values.rps);
    if (!Number.isInteger(rps) || rps < 1 || rps > RPS_CEILING) {
      throw new ConfigError(
        `--rps must be a whole number between 1 and ${RPS_CEILING} (got ${values.rps}).`,
      );
    }
  }

  const onConflict = values["on-conflict"] ?? "upsert";
  if (onConflict !== "upsert" && onConflict !== "skip" && onConflict !== "error") {
    throw new ConfigError(`--on-conflict must be upsert, skip or error (got ${onConflict}).`);
  }

  if (values.out !== undefined && command !== "plan") {
    throw new ConfigError("--out only applies to `migrate plan`.");
  }

  const color = values.color ?? (values["no-color"] === true ? "never" : "auto");
  if (!(COLOR_MODES as readonly string[]).includes(color)) {
    throw new ConfigError(`--color must be auto, always or never (got ${color}).`);
  }
  if (values["no-color"] === true && color !== "never") {
    throw new ConfigError("Pass either --color or --no-color, not both.");
  }

  return {
    command,
    planFile,
    from,
    fromKey,
    toKey,
    toUrl,
    rps,
    rpsGiven,
    only: from === "agentmail" ? null : resourceList("--only", values.only, RESOURCES),
    skip: from === "agentmail" ? [] : (resourceList("--skip", values.skip, RESOURCES) ?? []),
    agentmailOnly:
      from === "agentmail" ? resourceList("--only", values.only, AGENTMAIL_RESOURCES) : null,
    agentmailSkip:
      from === "agentmail" ? (resourceList("--skip", values.skip, AGENTMAIL_RESOURCES) ?? []) : [],
    segment: segmentList(values.segment),
    given: new Set(PLAN_OPTIONS.filter((name) => values[name] !== undefined)),
    onConflict,
    yes: values.yes === true,
    nonInteractive,
    json,
    out: values.out ?? null,
    report: values.report ?? null,
    color: color as ColorMode,
    verbose: values.verbose === true,
    freshWebhookSecrets: values["fresh-webhook-secrets"] === true,
    includeSent: values["include-sent"] === true,
    fresh: values.fresh === true,
    warnings,
  };
}

function minimal(command: "help" | "version"): Config {
  return {
    command,
    planFile: null,
    from: null,
    fromKey: { source: "prompt", value: null },
    toKey: { source: "prompt", value: null },
    toUrl: CLOUD_API_URL,
    rps: DEFAULT_RPS,
    rpsGiven: false,
    only: null,
    skip: [],
    agentmailOnly: null,
    agentmailSkip: [],
    segment: [],
    given: new Set(),
    onConflict: "upsert",
    yes: false,
    nonInteractive: true,
    json: false,
    out: null,
    report: null,
    color: "auto",
    verbose: false,
    freshWebhookSecrets: false,
    includeSent: false,
    fresh: false,
    warnings: [],
  };
}

export function helpText(): string {
  return `billionsend ${VERSION} — move an email account to BillionSend

Usage
  billionsend migrate --from resend                          connect, choose resources, plan, confirm, apply, summary
  billionsend migrate plan --from resend [--out plan.json]   read-only; exit 0 nothing to do, 2 changes, 1 error
  billionsend migrate --from agentmail                       AgentMail: domains, inboxes, lists, webhooks, history (safe to run again; \`migrate plan --from agentmail\` only reads)
  billionsend migrate apply [plan.json] [--yes]              apply a saved plan (with the options it was made with), or plan and apply in one go
  billionsend migrate status                                 what the last run created and what is left
  billionsend migrate rollback [--yes]                       delete only what this tool created
  billionsend broadcasts send | broadcasts get | emails send  send from the command line (see Sending below)
  billionsend --help | --version

Options
  --from <provider>          source provider: resend or agentmail
  --from-key-stdin           read the source API key from stdin (first line)
  --from-key <key>           source API key as an argument (visible in process lists; prefer the env var)
  --to-url <url>             BillionSend API URL (default ${CLOUD_API_URL})
  --to-key-stdin             read the BillionSend API key from stdin (second line when both stdin flags are set)
  --to-key <key>             BillionSend API key as an argument (same caveat)
  --rps <n>                  requests per second against the source (default ${DEFAULT_RPS}). Resend's team limit is ${MAX_RPS}, shared
                             with your production sending; the CLI prints the limit it detects and warns above it.
                             Go past ${MAX_RPS} only after Resend raised your limit (up to ${RPS_CEILING})
  --only <a,b>               migrate only these resources (for agentmail: ${AGENTMAIL_RESOURCES.join(", ")})
  --skip <a,b>               skip these resources; \`enrichment\` is the per-contact properties/topics pass
  --segment <name|id>        only these Resend segments: the segments, their members and the members' enrichment.
                             Repeat the flag or separate with commas; an unknown name or id exits 1 and lists the segments
  --on-conflict <mode>       contacts that already exist on the target: upsert (default), skip, error
  --include-sent             import sent broadcasts as drafts (skipped by default)
  --fresh-webhook-secrets    mint new webhook signing secrets instead of copying them (shown once in the report)
  --fresh                    ignore resume progress; keeps what earlier runs created so rollback still works
  --out <file>               \`migrate plan\`: write the plan as JSON
  --report <file>            also write the Markdown report to this path (\`migrate plan\`: the plan as Markdown)
  -y, --yes                  skip confirmations
  --non-interactive          never prompt; a missing input is exit 1 (automatic when stdin is not a terminal, and with --json)
  --json                     JSON on stdout, progress on stderr
  -v, --verbose              log every request: GET /contacts?limit=100 → 200 (143 ms)
  --color <mode>             auto (default: colors on a terminal, none when piped or NO_COLOR is set), always, never
  --no-color                 same as --color never
  -h, --help                 this text
  -V, --version              print the version

Resources
  ${RESOURCES.join(", ")}

${sendHelpText()}
Environment
  RESEND_API_KEY             source API key (full access; the tool only reads from Resend)
  AGENTMAIL_API_KEY          source API key for --from agentmail (read only)
  AGENTMAIL_BASE_URL         AgentMail API URL (default https://api.agentmail.to; https://api.agentmail.eu for the EU region)
  ${TARGET_KEY_ENV}        BillionSend API key (full access)
  ${TARGET_URL_ENV}       BillionSend API URL, same as --to-url
  NO_COLOR                   disable colors
  FORCE_COLOR                colors even when piped, same as --color always
  DO_NOT_TRACK               honored, as a no-op: this tool sends no telemetry, never phones home and never checks for updates

Files (mode 0600, never a key)
  .billionsend/migrate-state.json    ids created, resume cursors, plan hash
  .billionsend/migrate-report.json   the last run's report, also as migrate-report.md
  .billionsend/agentmail-state.json  an AgentMail run: the messages already imported; agentmail-report.md is its report

Exit codes
  0 ok · 1 error · 2 plan has changes (plan only) · 3 partial, some items failed (details in the report)

${TRADEMARK_NOTICE}
`;
}
