-- 账务并发安全、请求幂等与 Cron 性能索引加固（2026-12-24 评审修复）

-- 1) 记录已退款/拒付但因积分正被生成任务占用而尚未回收的待抵扣额度：
--    - pending_clawback：退款待回收额度（不可逆，生成失败退分时优先抵消）
--    - dispute_pending_clawback：争议待回收额度（可逆，争议期间被失败任务抵消时计入 orders.dispute_credits，
--      争议胜诉时仅清零本字段而不影响退款的 pending_clawback）
ALTER TABLE credit_grants ADD COLUMN pending_clawback INTEGER NOT NULL DEFAULT 0;
ALTER TABLE credit_grants ADD COLUMN dispute_pending_clawback INTEGER NOT NULL DEFAULT 0;

-- 2) 生成任务请求级幂等键：同一用户网络响应丢失后重试，直接返回原任务，不再二次扣积分与重复调上游
ALTER TABLE generations ADD COLUMN client_request_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_generations_user_client_request
  ON generations(user_id, client_request_id) WHERE client_request_id IS NOT NULL;

-- 3) Cron 成片清理与对账子查询索引：避免扫描全量 succeeded 任务和全量 mismatch 支付事件
CREATE INDEX IF NOT EXISTS idx_generations_retention_outputs
  ON generations(status, completed_at) WHERE status = 'succeeded' AND output_r2_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_events_order_status
  ON payment_events(order_id, status) WHERE order_id IS NOT NULL;
