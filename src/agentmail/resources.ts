/** The AgentMail migration's vocabulary for --only and --skip, in the order it writes them. */
export const AGENTMAIL_RESOURCES = ["domains", "inboxes", "lists", "webhooks", "messages"] as const;
export type AgentMailResource = (typeof AGENTMAIL_RESOURCES)[number];
