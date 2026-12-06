export const ACCOUNT_HEALTH_ERROR_KINDS = [
  "auth",
  "conn",
  "proxy",
  "quota",
  "ratelimit",
  "persist",
  "policy",
  "folder",
  "unknown",
] as const;

export type AccountHealthErrorKind = (typeof ACCOUNT_HEALTH_ERROR_KINDS)[number];

export interface AccountHealthRow {
  account_id: string;
  label: string | null;
  source: string | null;
  username: string | null;
  user_managed: number;
  last_sync_at: number | null;
  last_error: string | null;
  error_kind: AccountHealthErrorKind | null;
  fail_count: number;
  skip_until: number | null;
  idle_alive: number | null;
  poll_interval_seconds: number | null;
  updated_at: number;
  stale?: boolean;
  backing_off?: boolean;
}

export interface DaemonHeartbeat {
  started_at: number | null;
  accounts_count: number | null;
  socks5_egress: string | null;
  aggregator_version: string | null;
  updated_at: number;
  stale?: boolean;
}
