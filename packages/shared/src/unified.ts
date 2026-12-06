export const MUTATION_STATUSES = [
  "pending",
  "processing",
  "succeeded",
  "failed",
  "unsupported",
  "superseded",
] as const;

export type MutationStatus = (typeof MUTATION_STATUSES)[number];

export const MUTATION_OPS = [
  "set_read",
  "set_starred",
  "move",
  "delete",
] as const;

export type MutationOperation = (typeof MUTATION_OPS)[number];

export const OUTBOUND_STATUSES = [
  "pending",
  "processing",
  "succeeded",
  "failed",
  "unsupported",
  "superseded",
] as const;

export type OutboundJobStatus = (typeof OUTBOUND_STATUSES)[number];

export interface UnifiedEmailAttachment {
  id?: string;
  filename?: string;
  name?: string;
  contentType?: string;
  mime_type?: string;
  size?: number;
  downloadable?: boolean;
}

export interface UnifiedEmailSummary {
  id: string;
  source: string;
  account_id: string | null;
  from_addr: string;
  to_addr: string;
  subject: string | null;
  received_at: number;
  internal_date?: number | null;
  is_read: number;
  is_starred: number;
  source_folder?: string | null;
  has_attachments?: number | null;
  snippet?: string | null;
  text_body?: string | null;
  alias_addr?: string | null;
  delivered_to?: string | null;
  recipient_addrs_json?: string | null;
  recipients?: string[];
  alias?: string | null;
}

export interface UnifiedEmailDetail extends UnifiedEmailSummary {
  html_body?: string | null;
  headers_json?: string | null;
  flags_json?: string | null;
  attachments_json?: string | null;
  attachments?: UnifiedEmailAttachment[];
  provider?: string | null;
  provider_message_id?: string | null;
  provider_thread_id?: string | null;
  message_id_header?: string | null;
  in_reply_to?: string | null;
  references_json?: string | null;
}

export interface UnifiedListQuery {
  limit?: number;
  offset?: number;
  cursor?: string;
  with_count?: string | number;
  account_id?: string | string[];
  source?: string | string[];
  folder?: string;
  unread?: string | number;
  starred?: string | number;
  has_attachments?: string | number;
  q?: string;
  domain?: string;
  to_addr?: string;
  since?: number;
  until?: number;
}

export interface UnifiedListResponse {
  results: UnifiedEmailSummary[];
  count: number | null;
  next_cursor?: string | null;
  has_more?: boolean;
  incomplete?: boolean;
  degraded?: string[];
  stale?: string[];
  unavailable_mailbox_ids?: string[];
}

export interface UnifiedMutationResult {
  ok: boolean;
  status: string;
  job_id?: string;
  error?: string;
}
