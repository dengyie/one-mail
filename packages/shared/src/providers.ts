export const MAIL_ACCOUNT_SOURCES = [
  "imap_gmail",
  "imap_outlook",
  "imap_qq",
  "imap_163",
  "imap_custom",
  "graph_outlook",
  "agently",
] as const;

export type MailAccountSource = (typeof MAIL_ACCOUNT_SOURCES)[number];

export const ALL_EMAIL_SOURCES = [
  "cf_routing",
  ...MAIL_ACCOUNT_SOURCES,
] as const;

export type EmailSource = (typeof ALL_EMAIL_SOURCES)[number];

export const OUTBOUND_ATTACHMENT_UNSUPPORTED_SOURCES = [
  "graph_outlook",
  "agently",
] as const;

export const OAUTH_PROVIDERS = [
  "gmail",
  "outlook",
  "msa",
  "hotmail",
  "outlook_personal",
  "graph",
  "agently",
] as const;

export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

export const MAIL_PROTOCOLS = ["auto", "imap", "pop3"] as const;

export type MailProtocol = (typeof MAIL_PROTOCOLS)[number];
