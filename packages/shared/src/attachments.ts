export const OUTBOUND_ATTACHMENT_LIMITS = {
  MAX_FILE_BYTES: 10 * 1024 * 1024,
  MAX_COUNT: 10,
  MAX_TOTAL_BYTES: 15 * 1024 * 1024,
  MAX_PENDING_COUNT: 20,
  MAX_PENDING_BYTES: 60 * 1024 * 1024,
  MAX_ENCODED_FILENAME_LEN: 1024,
  ORPHAN_TTL_MS: 48 * 60 * 60 * 1000,
} as const;

export const OUTBOUND_ATTACHMENT_ERROR_CODES = {
  TOO_LARGE: "attachment_too_large",
  PENDING_QUOTA_EXCEEDED: "pending_quota_exceeded",
} as const;

export type OutboundAttachmentErrorCode =
  (typeof OUTBOUND_ATTACHMENT_ERROR_CODES)[keyof typeof OUTBOUND_ATTACHMENT_ERROR_CODES];
