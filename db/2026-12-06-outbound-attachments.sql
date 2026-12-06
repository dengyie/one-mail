-- one-mail: 外部账号发信的待发附件。
-- 附件先由 /api/outbound_attachments 上传并落一行；发信时只引用 id，
-- 入队成功后把 job_id 绑定到本次 outbound_mail_jobs 行。job 进入终态后
-- consumed_at 被标记、对象删除并删行；上传成功但 48 小时内未绑定 job 的
-- 孤儿行由 retention 清理。
--
-- storage_key 只由服务端生成（随机 32 字节 -> base64url -> unified/<43>），
-- 客户端永远不能指定。本文件只建新表，完全幂等，可反复执行。

CREATE TABLE IF NOT EXISTS outbound_attachments (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  job_id TEXT,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbound_attachments_user ON outbound_attachments(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_outbound_attachments_job ON outbound_attachments(job_id);
CREATE INDEX IF NOT EXISTS idx_outbound_attachments_created ON outbound_attachments(created_at);
CREATE INDEX IF NOT EXISTS idx_outbound_attachments_consumed
  ON outbound_attachments(consumed_at) WHERE consumed_at IS NOT NULL;
