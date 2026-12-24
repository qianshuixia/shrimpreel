import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultStyle, site } from '#/config/site'
import { generationRefundStatements, ledgerStatements } from '#/server/credits'
import { processPaymentEvent, refundOrder } from '#/server/orders'
import { grantDueSubscriptions } from '#/server/subscriptions'
import type { OrderRow } from '#/server/types'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

vi.mock('#/server/notifications', () => ({
  notifyOrderPaid: async () => {},
  notifyDispute: async () => {},
  notifyGenerationFinished: async () => {},
}))

describe('账务并发与状态机加固回归（2026-12-24 评审 P0）', () => {
  let sqlite: DatabaseSync
  let env: Env

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    sqlite.exec('PRAGMA foreign_keys = ON')
    migrate(sqlite)
    const now = new Date().toISOString()
    sqlite.prepare(`INSERT INTO users (id, email, credits, status, created_at) VALUES ('u1', 'u1@example.com', 0, 'active', ?)`).run(now)
    sqlite
      .prepare(`INSERT INTO uploads (id, user_id, r2_key, content_type, size_bytes, sha256, created_at) VALUES ('upl_1', 'u1', 'uploads/u1/upl_1', 'image/jpeg', 100, 'abc', ?)`)
      .run(now)
    env = {
      DB: d1Shim(sqlite),
      KV: kvShim(),
      APP_ENV: 'test',
      SITE_URL: `https://${site.domain}`,
      WAFFO_PRODUCTS: '{}',
      DODO_PRODUCTS: '{}',
      STRIPE_PRODUCTS: '{}',
    } as unknown as Env
  })

  const balance = () => (sqlite.prepare(`SELECT credits FROM users WHERE id = 'u1'`).get() as { credits: number }).credits

  it('P0-2 全额退款先于生成失败到达：失败退分被待回收额度抵消，绝不凭空生分', async () => {
    const db = env.DB
    const now = new Date().toISOString()
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_1', 'u1', 'waffo', 'starter', 6, 499, 'USD', 'paid', 499, 'USD', 'PAY_1', ?, ?, ?)`,
      )
      .run(now, now, now)
    await db.batch(ledgerStatements(db, { userId: 'u1', delta: 6, reason: 'purchase', refId: 'ord_1', idempotencyKey: 'order:ord_1' }))
    expect(balance()).toBe(6)

    // 提交生成任务占用全部 6 积分
    await db.batch([
      db
        .prepare(
          `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, created_at, updated_at)
           VALUES ('gen_1', 'u1', '${defaultStyle.id}', 'short', 6, 6, 'upl_1', 'processing', 'mock', ?, ?)`,
        )
        .bind(now, now),
      ...ledgerStatements(db, { userId: 'u1', delta: -6, reason: 'generation', refId: 'gen_1', idempotencyKey: 'generation:gen_1' }),
    ])
    expect(balance()).toBe(0)

    // 支付全额退款到达（余额为 0，记录待回收 6 积分）
    const orderRow = sqlite.prepare(`SELECT * FROM orders WHERE id = 'ord_1'`).get() as unknown as OrderRow
    expect(await refundOrder(db, orderRow, { refundKey: 'REF_1', amountCents: 499, note: 'full refund' })).toBe(true)
    expect(balance()).toBe(0)

    // 随后生成任务失败，触发退积分：应全部被 pending_clawback 抵消，余额维持 0
    await db.batch([
      db.prepare(`UPDATE generations SET status = 'failed', refunded = 1, updated_at = ? WHERE id = 'gen_1'`).bind(now),
      ...generationRefundStatements(db, 'gen_1', 'provider_failed', now),
    ])
    expect(balance()).toBe(0)
    const grant = sqlite.prepare(`SELECT remaining, pending_clawback FROM credit_grants WHERE ref_id = 'ord_1'`).get() as {
      remaining: number
      pending_clawback: number
    }
    expect(grant).toEqual({ remaining: 0, pending_clawback: 0 })
  })

  it('P0-2 部分退款先于生成失败到达：仅退回未退款部分的净积分', async () => {
    const db = env.DB
    const now = new Date().toISOString()
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_p', 'u1', 'waffo', 'starter', 6, 600, 'USD', 'paid', 600, 'USD', 'PAY_P', ?, ?, ?)`,
      )
      .run(now, now, now)
    await db.batch(ledgerStatements(db, { userId: 'u1', delta: 6, reason: 'purchase', refId: 'ord_p', idempotencyKey: 'order:ord_p' }))
    await db.batch([
      db
        .prepare(
          `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, created_at, updated_at)
           VALUES ('gen_p', 'u1', '${defaultStyle.id}', 'short', 6, 6, 'upl_1', 'processing', 'mock', ?, ?)`,
        )
        .bind(now, now),
      ...ledgerStatements(db, { userId: 'u1', delta: -6, reason: 'generation', refId: 'gen_p', idempotencyKey: 'generation:gen_p' }),
    ])

    // 部分退款 200/600（应回收 2 积分）
    const orderRow = sqlite.prepare(`SELECT * FROM orders WHERE id = 'ord_p'`).get() as unknown as OrderRow
    expect(await refundOrder(db, orderRow, { refundKey: 'REF_P', amountCents: 200, note: 'partial refund' })).toBe(true)

    // 任务失败后只应退回 6 - 2 = 4 积分
    await db.batch([
      db.prepare(`UPDATE generations SET status = 'failed', refunded = 1, updated_at = ? WHERE id = 'gen_p'`).bind(now),
      ...generationRefundStatements(db, 'gen_p', 'provider_failed', now),
    ])
    expect(balance()).toBe(4)
  })

  it('P0-5 多笔不同部分退款持同一旧快照并发提交：CAS 冲突重算后退满必变 refunded 且不超扣', async () => {
    const db = env.DB
    const now = new Date().toISOString()
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_c', 'u1', 'stripe', 'starter', 6, 499, 'USD', 'paid', 499, 'USD', 'pi_c', ?, ?, ?)`,
      )
      .run(now, now, now)
    await db.batch(ledgerStatements(db, { userId: 'u1', delta: 6, reason: 'purchase', refId: 'ord_c', idempotencyKey: 'order:ord_c' }))

    // 三笔不同退款都持有初始未退款的同一旧快照
    const staleSnapshot = sqlite.prepare(`SELECT * FROM orders WHERE id = 'ord_c'`).get() as unknown as OrderRow
    await Promise.all([
      refundOrder(db, staleSnapshot, { refundKey: 're_1', amountCents: 125, note: 'p1' }),
      refundOrder(db, staleSnapshot, { refundKey: 're_2', amountCents: 125, note: 'p2' }),
      refundOrder(db, staleSnapshot, { refundKey: 're_3', amountCents: 249, note: 'p3' }),
    ])

    const finalOrder = sqlite.prepare(`SELECT status, refunded_amount_cents, refunded_credits FROM orders WHERE id = 'ord_c'`).get() as {
      status: string
      refunded_amount_cents: number
      refunded_credits: number
    }
    expect(finalOrder).toEqual({ status: 'refunded', refunded_amount_cents: 499, refunded_credits: 6 })
    expect(balance()).toBe(0)
  })

  it('P0-4 续费退款先于续费扣款到达（metadata 含首单号但 paymentId 不同）：不误扣首单且抛错等待重试', async () => {
    const now = new Date().toISOString()
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_first', 'u1', 'waffo', 'monthly', 48, 1490, 'USD', 'paid', 1490, 'USD', 'PAY_FIRST', ?, ?, ?)`,
      )
      .run(now, now, now)
    await env.DB.batch(ledgerStatements(env.DB, { userId: 'u1', delta: 48, reason: 'purchase', refId: 'ord_first', idempotencyKey: 'order:ord_first' }))

    // 续费退款携带新支付号 PAY_RENEW_2，但 metadata.orderId 仍是首单 ord_first
    await expect(
      processPaymentEvent(
        env,
        'waffo',
        {
          kind: 'refunded',
          eventId: 'evt_ref_renew',
          eventType: 'refund.succeeded',
          orderId: 'ord_first',
          providerPaymentId: 'PAY_RENEW_2',
          refundId: 'REF_RENEW_2',
          refundAmountCents: 1490,
          originalAmountCents: 1490,
        },
        '{}',
      ),
    ).rejects.toThrow(/refunded before payment/)

    // 首单完全不受误伤
    const first = sqlite.prepare(`SELECT status, refunded_amount_cents FROM orders WHERE id = 'ord_first'`).get()
    expect(first).toEqual({ status: 'paid', refunded_amount_cents: 0 })
    expect(balance()).toBe(48)
  })

  it('P0-3 Waffo 年付续费扣款与状态回调交错：新周期的 next_grant_at 保持有效不被置空', async () => {
    const start1 = '2026-01-01T00:00:00.000Z'
    const end1 = '2027-01-01T00:00:00.000Z'
    const start2 = '2027-01-01T00:00:00.000Z'
    const end2 = '2028-01-01T00:00:00.000Z'

    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, created_at, updated_at)
         VALUES ('ord_y1', 'u1', 'waffo', 'yearly', 48, 14900, 'USD', 'pending', ?, ?)`,
      )
      .run(start1, start1)

    await processPaymentEvent(
      env,
      'waffo',
      {
        kind: 'paid',
        eventId: 'PAY_Y1',
        eventType: 'subscription.payment_succeeded',
        orderId: 'ord_y1',
        providerOrderId: 'ORD_SUB_1',
        providerPaymentId: 'PAY_Y1',
        paidAmount: '149.00',
        paidCurrency: 'USD',
        paidAmountCents: 14900,
        subscription: { providerSubscriptionId: 'ORD_SUB_1', periodStart: start1, periodEnd: end1 },
      },
      '{}',
    )

    // 先到续费扣款（建立新周期 2027-01-01 -> 2028-01-01），再紧跟周期校正回调
    await processPaymentEvent(
      env,
      'waffo',
      {
        kind: 'paid',
        eventId: 'PAY_Y2',
        eventType: 'subscription.payment_succeeded',
        orderId: 'ord_y1',
        providerOrderId: 'ORD_SUB_1',
        providerPaymentId: 'PAY_Y2',
        paidAmount: '149.00',
        paidCurrency: 'USD',
        paidAmountCents: 14900,
        subscription: { providerSubscriptionId: 'ORD_SUB_1', periodStart: start2, periodEnd: end2 },
      },
      '{}',
    )
    await processPaymentEvent(
      env,
      'waffo',
      {
        kind: 'subscription',
        eventId: 'sub_renewed_y2',
        eventType: 'subscription.renewed',
        orderId: 'ord_y1',
        providerSubscriptionId: 'ORD_SUB_1',
        providerCustomerId: null,
        status: 'active',
        cancelAtPeriodEnd: false,
        periodStart: start2,
        periodEnd: end2,
        productId: null,
        site: null,
        occurredAt: '2027-01-01T00:01:00.000Z',
      },
      '{}',
    )

    const sub = sqlite.prepare(`SELECT grants_done, next_grant_at, current_period_start, current_period_end FROM subscriptions WHERE provider_subscription_id = 'ORD_SUB_1'`).get() as {
      grants_done: number
      next_grant_at: string | null
      current_period_start: string
      current_period_end: string
    }
    expect(sub.grants_done).toBe(1)
    expect(sub.next_grant_at).toBe('2027-02-01T00:00:00.000Z')
    expect(sub.current_period_start).toBe(start2)
    expect(sub.current_period_end).toBe(end2)
  })

  it('B1 多批次订单（purchase + dispute_won）全额退款后双任务失败：跨多批次写入待回收，绝不凭空生分', async () => {
    const db = env.DB
    const now = new Date().toISOString()
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_multi', 'u1', 'stripe', 'starter', 12, 990, 'USD', 'paid', 990, 'USD', 'pi_multi', ?, ?, ?)`,
      )
      .run(now, now, now)
    await db.batch(ledgerStatements(db, { userId: 'u1', delta: 12, reason: 'purchase', refId: 'ord_multi', idempotencyKey: 'order:ord_multi' }))

    // 任务 A 消耗 6 积分
    await db.batch([
      db
        .prepare(
          `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, created_at, updated_at)
           VALUES ('gen_a', 'u1', '${defaultStyle.id}', 'short', 6, 6, 'upl_1', 'processing', 'mock', ?, ?)`,
        )
        .bind(now, now),
      ...ledgerStatements(db, { userId: 'u1', delta: -6, reason: 'generation', refId: 'gen_a', idempotencyKey: 'generation:gen_a' }),
    ])

    // 争议 opened 回收剩余 6，随后 won 新建 6 积分的 dispute_won 批次
    await processPaymentEvent(
      env,
      'stripe',
      { kind: 'disputed', eventId: 'dp_o_1', eventType: 'charge.dispute.created', orderId: null, providerPaymentId: 'pi_multi', disputeId: 'dp_m', stage: 'opened', amountCents: 990, reason: 'fraud' },
      '{}',
    )
    await processPaymentEvent(
      env,
      'stripe',
      { kind: 'disputed', eventId: 'dp_w_1', eventType: 'charge.dispute.closed', orderId: null, providerPaymentId: 'pi_multi', disputeId: 'dp_m', stage: 'won', amountCents: 990, reason: 'fraud' },
      '{}',
    )
    expect(balance()).toBe(6)

    // 任务 B 消耗新批次的 6 积分
    await db.batch([
      db
        .prepare(
          `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, created_at, updated_at)
           VALUES ('gen_b', 'u1', '${defaultStyle.id}', 'short', 6, 6, 'upl_1', 'processing', 'mock', ?, ?)`,
        )
        .bind(now, now),
      ...ledgerStatements(db, { userId: 'u1', delta: -6, reason: 'generation', refId: 'gen_b', idempotencyKey: 'generation:gen_b' }),
    ])
    expect(balance()).toBe(0)

    // 全额退款（12 积分全被 A、B 占用，跨越 purchase 与 dispute_won 两个批次）
    const orderRow = sqlite.prepare(`SELECT * FROM orders WHERE id = 'ord_multi'`).get() as unknown as OrderRow
    expect(await refundOrder(db, orderRow, { refundKey: 're_multi', amountCents: 990, note: 'full' })).toBe(true)

    // 两个任务均失败：全部被两批次各自的 pending_clawback 抵消，余额必须仍为 0
    for (const gid of ['gen_a', 'gen_b']) {
      await db.batch([
        db.prepare(`UPDATE generations SET status = 'failed', refunded = 1, updated_at = ? WHERE id = ?`).bind(now, gid),
        ...generationRefundStatements(db, gid, 'failed', now),
      ])
    }
    expect(balance()).toBe(0)
  })

  it('B2 争议期间任务失败被抵消后争议胜诉补回积分（不丢分）；先争议再全额退款后争议胜诉不解除退款回收（不重生分）', async () => {
    const db = env.DB
    const now = new Date().toISOString()

    // 路径 1：用户不丢分
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_d1', 'u1', 'stripe', 'starter', 6, 499, 'USD', 'paid', 499, 'USD', 'pi_d1', ?, ?, ?)`,
      )
      .run(now, now, now)
    await db.batch(ledgerStatements(db, { userId: 'u1', delta: 6, reason: 'purchase', refId: 'ord_d1', idempotencyKey: 'order:ord_d1' }))
    await db.batch([
      db
        .prepare(
          `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, created_at, updated_at)
           VALUES ('gen_d1', 'u1', '${defaultStyle.id}', 'short', 6, 6, 'upl_1', 'processing', 'mock', ?, ?)`,
        )
        .bind(now, now),
      ...ledgerStatements(db, { userId: 'u1', delta: -6, reason: 'generation', refId: 'gen_d1', idempotencyKey: 'generation:gen_d1' }),
    ])
    await processPaymentEvent(
      env,
      'stripe',
      { kind: 'disputed', eventId: 'dp_d1_o', eventType: 'charge.dispute.created', orderId: null, providerPaymentId: 'pi_d1', disputeId: 'dp_d1', stage: 'opened', amountCents: 499, reason: 'fraud' },
      '{}',
    )
    // 任务失败被争议挂账抵消
    await db.batch([
      db.prepare(`UPDATE generations SET status = 'failed', refunded = 1, updated_at = ? WHERE id = 'gen_d1'`).bind(now),
      ...generationRefundStatements(db, 'gen_d1', 'failed', now),
    ])
    expect(balance()).toBe(0)
    // 争议胜诉：应补回被抵消的 6 积分
    await processPaymentEvent(
      env,
      'stripe',
      { kind: 'disputed', eventId: 'dp_d1_w', eventType: 'charge.dispute.closed', orderId: null, providerPaymentId: 'pi_d1', disputeId: 'dp_d1', stage: 'won', amountCents: 499, reason: 'fraud' },
      '{}',
    )
    expect(balance()).toBe(6)

    // 路径 2：先争议、再全额退款、再争议胜诉、最后任务失败 → 余额不能恢复已退积分
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_d2', 'u1', 'stripe', 'starter', 6, 499, 'USD', 'paid', 499, 'USD', 'pi_d2', ?, ?, ?)`,
      )
      .run(now, now, now)
    await db.batch(ledgerStatements(db, { userId: 'u1', delta: 6, reason: 'purchase', refId: 'ord_d2', idempotencyKey: 'order:ord_d2' }))
    // 清掉路径 1 的 6 分便于观察路径 2（直接让任务消耗新批次）
    await db.batch([
      db
        .prepare(
          `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, created_at, updated_at)
           VALUES ('gen_d2', 'u1', '${defaultStyle.id}', 'medium', 12, 12, 'upl_1', 'processing', 'mock', ?, ?)`,
        )
        .bind(now, now),
      ...ledgerStatements(db, { userId: 'u1', delta: -12, reason: 'generation', refId: 'gen_d2', idempotencyKey: 'generation:gen_d2' }),
    ])
    expect(balance()).toBe(0)
    await processPaymentEvent(
      env,
      'stripe',
      { kind: 'disputed', eventId: 'dp_d2_o', eventType: 'charge.dispute.created', orderId: null, providerPaymentId: 'pi_d2', disputeId: 'dp_d2', stage: 'opened', amountCents: 499, reason: 'fraud' },
      '{}',
    )
    const ord2 = sqlite.prepare(`SELECT * FROM orders WHERE id = 'ord_d2'`).get() as unknown as OrderRow
    expect(await refundOrder(db, ord2, { refundKey: 're_d2', amountCents: 499, note: 'refund during dispute' })).toBe(true)
    await processPaymentEvent(
      env,
      'stripe',
      { kind: 'disputed', eventId: 'dp_d2_w', eventType: 'charge.dispute.closed', orderId: null, providerPaymentId: 'pi_d2', disputeId: 'dp_d2', stage: 'won', amountCents: 499, reason: 'fraud' },
      '{}',
    )
    await db.batch([
      db.prepare(`UPDATE generations SET status = 'failed', refunded = 1, updated_at = ? WHERE id = 'gen_d2'`).bind(now),
      ...generationRefundStatements(db, 'gen_d2', 'failed', now),
    ])
    // gen_d2 消耗了 ord_d1 的 6 分（未退款）+ ord_d2 的 6 分（已全额退款），失败后只能退回未退款的 6 分，绝不能退成 12 分
    expect(balance()).toBe(6)
  })

  it('B3 退款 CAS 覆盖 orders.credits：退款读取旧 credits 后期间年付补发增加 credits，CAS 自动重读并足额回收', async () => {
    const db = env.DB
    const now = new Date().toISOString()
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_sub_cas', 'u1', 'stripe', 'yearly', 6, 14900, 'USD', 'paid', 14900, 'USD', 'pi_sc', ?, ?, ?)`,
      )
      .run(now, now, now)
    await db.batch(ledgerStatements(db, { userId: 'u1', delta: 6, reason: 'subscription', refId: 'ord_sub_cas', idempotencyKey: 'order:ord_sub_cas' }))

    const staleOrder = sqlite.prepare(`SELECT * FROM orders WHERE id = 'ord_sub_cas'`).get() as unknown as OrderRow
    // 模拟 Cron 补发把订单 credits 增至 12 并发放新批次
    await db.batch([
      ...ledgerStatements(db, { userId: 'u1', delta: 6, reason: 'subscription', refId: 'ord_sub_cas', idempotencyKey: 'subscription_grant:ord_sub_cas:1' }),
      db.prepare(`UPDATE orders SET credits = 12 WHERE id = 'ord_sub_cas'`),
    ])
    expect(balance()).toBe(12)

    // 退款持旧快照（credits=6）提交：CAS 应冲突重读最新 credits=12 并全额回收 12 积分
    expect(await refundOrder(db, staleOrder, { refundKey: 're_sc', amountCents: 14900, note: 'full' })).toBe(true)
    expect(balance()).toBe(0)
    expect(sqlite.prepare(`SELECT status, refunded_credits FROM orders WHERE id = 'ord_sub_cas'`).get()).toEqual({
      status: 'refunded',
      refunded_credits: 12,
    })
  })

  it('B5 无 orderId 的 Stripe 乱序退款在存在 pending 订单时不记 ignored，付款入账后重放成功回收', async () => {
    const now = new Date().toISOString()
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, created_at, updated_at)
         VALUES ('ord_st1', 'u1', 'stripe', 'starter', 6, 499, 'USD', 'pending', ?, ?)`,
      )
      .run(now, now)

    const refundEvent = {
      kind: 'refunded' as const,
      eventId: 'evt_re_early',
      eventType: 'refund.updated',
      orderId: null,
      providerPaymentId: 'pi_st1',
      refundId: 're_st1',
      refundAmountCents: 499,
      originalAmountCents: null,
    }
    // 退款先到且 orderId 为空：应抛错记 failed，不被永久 ignored
    await expect(processPaymentEvent(env, 'stripe', refundEvent, '{}')).rejects.toThrow(/refunded before payment/)
    expect(sqlite.prepare(`SELECT status FROM payment_events WHERE event_id = 'evt_re_early'`).get()).toEqual({ status: 'failed' })

    // 付款到达入账
    await processPaymentEvent(
      env,
      'stripe',
      {
        kind: 'paid',
        eventId: 'evt_paid_st1',
        eventType: 'checkout.session.completed',
        orderId: 'ord_st1',
        providerOrderId: 'cs_st1',
        providerPaymentId: 'pi_st1',
        paidAmount: '4.99',
        paidCurrency: 'USD',
        paidAmountCents: 499,
      },
      '{}',
    )
    expect(balance()).toBe(6)

    // 支付商重试原退款事件：成功匹配并全额回收
    const replayed = await processPaymentEvent(env, 'stripe', refundEvent, '{}')
    expect(replayed).toMatchObject({ status: 'processed', orderId: 'ord_st1' })
    expect(balance()).toBe(0)
    expect(sqlite.prepare(`SELECT status, refunded_amount_cents FROM orders WHERE id = 'ord_st1'`).get()).toEqual({
      status: 'refunded',
      refunded_amount_cents: 499,
    })
  })

  it('B1 扩展：原批次被任务占用且 won 批次刚被退款扣空时，待回收只挂到有在途任务的原批次', async () => {
    const db = env.DB
    const now = new Date().toISOString()
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_b1x', 'u1', 'stripe', 'starter', 12, 990, 'USD', 'paid', 990, 'USD', 'pi_b1x', ?, ?, ?)`,
      )
      .run(now, now, now)
    await db.batch(ledgerStatements(db, { userId: 'u1', delta: 12, reason: 'purchase', refId: 'ord_b1x', idempotencyKey: 'order:ord_b1x' }))

    // 任务 A 消耗原 purchase 批次 6 分
    await db.batch([
      db
        .prepare(
          `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, created_at, updated_at)
           VALUES ('gen_b1x', 'u1', '${defaultStyle.id}', 'short', 6, 6, 'upl_1', 'processing', 'mock', ?, ?)`,
        )
        .bind(now, now),
      ...ledgerStatements(db, { userId: 'u1', delta: -6, reason: 'generation', refId: 'gen_b1x', idempotencyKey: 'generation:gen_b1x' }),
    ])
    // dispute opened 回收剩余 6 分 -> dispute won 新建 6 分 dispute_won 批次（无任务占用）
    await processPaymentEvent(
      env,
      'stripe',
      { kind: 'disputed', eventId: 'dp_b1x_o', eventType: 'charge.dispute.created', orderId: null, providerPaymentId: 'pi_b1x', disputeId: 'dp_b1x', stage: 'opened', amountCents: 990, reason: 'fraud' },
      '{}',
    )
    await processPaymentEvent(
      env,
      'stripe',
      { kind: 'disputed', eventId: 'dp_b1x_w', eventType: 'charge.dispute.closed', orderId: null, providerPaymentId: 'pi_b1x', disputeId: 'dp_b1x', stage: 'won', amountCents: 990, reason: 'fraud' },
      '{}',
    )
    expect(balance()).toBe(6)

    // 直接全额退款：应扣空 dispute_won 批次的 6 分，并把剩余 6 分 pending_clawback 精准挂到有在途任务 A 的原 purchase 批次
    const ord = sqlite.prepare(`SELECT * FROM orders WHERE id = 'ord_b1x'`).get() as unknown as OrderRow
    expect(await refundOrder(db, ord, { refundKey: 're_b1x', amountCents: 990, note: 'full' })).toBe(true)
    expect(balance()).toBe(0)

    // 任务 A 失败：原批次待回收 6 分被全额抵消，余额必须仍为 0
    await db.batch([
      db.prepare(`UPDATE generations SET status = 'failed', refunded = 1, updated_at = ? WHERE id = 'gen_b1x'`).bind(now),
      ...generationRefundStatements(db, 'gen_b1x', 'failed', now),
    ])
    expect(balance()).toBe(0)
    expect(sqlite.prepare(`SELECT status, refunded_credits FROM orders WHERE id = 'ord_b1x'`).get()).toEqual({
      status: 'refunded',
      refunded_credits: 12,
    })
  })

  it('B2 并发交错：dispute won 与失败退分 / 全额退款交错时 CAS 自动重读，既不丢分也不超发', async () => {
    const db = env.DB
    const now = new Date().toISOString()

    // 路径 A：won 读到 dispute_credits=0，提交前任务失败累加为 6 -> CAS 重读后准确恢复 6 分
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_race_a', 'u1', 'stripe', 'starter', 6, 499, 'USD', 'paid', 499, 'USD', 'pi_ra', ?, ?, ?)`,
      )
      .run(now, now, now)
    await db.batch(ledgerStatements(db, { userId: 'u1', delta: 6, reason: 'purchase', refId: 'ord_race_a', idempotencyKey: 'order:ord_race_a' }))
    await db.batch([
      db
        .prepare(
          `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, created_at, updated_at)
           VALUES ('gen_ra', 'u1', '${defaultStyle.id}', 'short', 6, 6, 'upl_1', 'processing', 'mock', ?, ?)`,
        )
        .bind(now, now),
      ...ledgerStatements(db, { userId: 'u1', delta: -6, reason: 'generation', refId: 'gen_ra', idempotencyKey: 'generation:gen_ra' }),
    ])
    await processPaymentEvent(
      env,
      'stripe',
      { kind: 'disputed', eventId: 'dp_ra_o', eventType: 'charge.dispute.created', orderId: null, providerPaymentId: 'pi_ra', disputeId: 'dp_ra', stage: 'opened', amountCents: 499, reason: 'fraud' },
      '{}',
    )
    let injectedA = false
    const raceEnvA = {
      ...env,
      DB: new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === 'batch') {
            return async (stmts: D1PreparedStatement[]) => {
              if (!injectedA) {
                injectedA = true
                await target.batch([
                  target.prepare(`UPDATE generations SET status = 'failed', refunded = 1, updated_at = ? WHERE id = 'gen_ra'`).bind(now),
                  ...generationRefundStatements(target, 'gen_ra', 'failed', now),
                ])
              }
              return target.batch(stmts)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      }),
    }
    const resA = await processPaymentEvent(
      raceEnvA,
      'stripe',
      { kind: 'disputed', eventId: 'dp_ra_w', eventType: 'charge.dispute.closed', orderId: null, providerPaymentId: 'pi_ra', disputeId: 'dp_ra', stage: 'won', amountCents: 499, reason: 'fraud' },
      '{}',
    )
    expect(resA).toMatchObject({ status: 'processed', credits: 6 })
    expect(balance()).toBe(6)

    // 路径 B：won 读到可恢复 6 分，提交前全额退款先完成 -> CAS 重读看到 refunded，恢复 0 分，余额不超发
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_race_b', 'u1', 'stripe', 'starter', 6, 499, 'USD', 'paid', 499, 'USD', 'pi_rb', ?, ?, ?)`,
      )
      .run(now, now, now)
    await db.batch(ledgerStatements(db, { userId: 'u1', delta: 6, reason: 'purchase', refId: 'ord_race_b', idempotencyKey: 'order:ord_race_b' }))
    await processPaymentEvent(
      env,
      'stripe',
      { kind: 'disputed', eventId: 'dp_rb_o', eventType: 'charge.dispute.created', orderId: null, providerPaymentId: 'pi_rb', disputeId: 'dp_rb', stage: 'opened', amountCents: 499, reason: 'fraud' },
      '{}',
    )
    expect(balance()).toBe(6)
    let injectedB = false
    const raceEnvB = {
      ...env,
      DB: new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === 'batch') {
            return async (stmts: D1PreparedStatement[]) => {
              if (!injectedB) {
                injectedB = true
                const ordB = sqlite.prepare(`SELECT * FROM orders WHERE id = 'ord_race_b'`).get() as unknown as OrderRow
                await refundOrder(target, ordB, { refundKey: 're_rb', amountCents: 499, note: 'full' })
              }
              return target.batch(stmts)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      }),
    }
    const resB = await processPaymentEvent(
      raceEnvB,
      'stripe',
      { kind: 'disputed', eventId: 'dp_rb_w', eventType: 'charge.dispute.closed', orderId: null, providerPaymentId: 'pi_rb', disputeId: 'dp_rb', stage: 'won', amountCents: 499, reason: 'fraud' },
      '{}',
    )
    expect(resB).toMatchObject({ status: 'processed', credits: 0 })
    expect(balance()).toBe(6)
  })

  it('B2 并发耗尽：won 连续 4 次 CAS 冲突时抛错记 failed 不误判 duplicate，重放后全额恢复', async () => {
    const db = env.DB
    const now = new Date().toISOString()
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, paid_amount_cents, paid_currency, provider_payment_id, created_at, paid_at, updated_at)
         VALUES ('ord_race_c', 'u1', 'stripe', 'party', 48, 2990, 'USD', 'paid', 2990, 'USD', 'pi_rc', ?, ?, ?)`,
      )
      .run(now, now, now)
    await db.batch(ledgerStatements(db, { userId: 'u1', delta: 48, reason: 'purchase', refId: 'ord_race_c', idempotencyKey: 'order:ord_race_c' }))
    for (let i = 1; i <= 4; i++) {
      await db.batch([
        db
          .prepare(
            `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, status, provider, created_at, updated_at)
             VALUES (?, 'u1', '${defaultStyle.id}', 'short', 6, 6, 'upl_1', 'processing', 'mock', ?, ?)`,
          )
          .bind(`gen_rc_${i}`, now, now),
        ...ledgerStatements(db, { userId: 'u1', delta: -6, reason: 'generation', refId: `gen_rc_${i}`, idempotencyKey: `generation:gen_rc_${i}` }),
      ])
    }
    await processPaymentEvent(
      env,
      'stripe',
      { kind: 'disputed', eventId: 'dp_rc_o', eventType: 'charge.dispute.created', orderId: null, providerPaymentId: 'pi_rc', disputeId: 'dp_rc', stage: 'opened', amountCents: 2990, reason: 'fraud' },
      '{}',
    )
    expect(balance()).toBe(0)
    let failIdx = 0
    const raceEnvC = {
      ...env,
      DB: new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === 'batch') {
            return async (stmts: D1PreparedStatement[]) => {
              if (failIdx < 4) {
                failIdx += 1
                const gid = `gen_rc_${failIdx}`
                await target.batch([
                  target.prepare(`UPDATE generations SET status = 'failed', refunded = 1, updated_at = ? WHERE id = ?`).bind(now, gid),
                  ...generationRefundStatements(target, gid, 'failed', now),
                ])
              }
              return target.batch(stmts)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      }),
    }
    const wonEventC = {
      kind: 'disputed' as const,
      eventId: 'dp_rc_w',
      eventType: 'charge.dispute.closed',
      orderId: null,
      providerPaymentId: 'pi_rc',
      disputeId: 'dp_rc',
      stage: 'won' as const,
      amountCents: 2990,
      reason: 'fraud',
    }
    await expect(processPaymentEvent(raceEnvC, 'stripe', wonEventC, '{}')).rejects.toThrow(/dispute won retry exhausted/)
    expect(sqlite.prepare(`SELECT status FROM payment_events WHERE event_id = 'dp_rc_w'`).get()).toEqual({ status: 'failed' })
    expect(sqlite.prepare(`SELECT dispute_status, dispute_credits FROM orders WHERE id = 'ord_race_c'`).get()).toEqual({
      dispute_status: 'open',
      dispute_credits: 48,
    })

    // 支付商重放同一 won 事件：无并发冲突后成功恢复全部 48 积分
    const replayedC = await processPaymentEvent(env, 'stripe', wonEventC, '{}')
    expect(replayedC).toMatchObject({ status: 'processed', credits: 48 })
    expect(balance()).toBe(48)
  })

  it('B5 扩展：无 pending 订单时的续费乱序退款与 failed 无凭证单乱序退款均不记 ignored，付款到达后重放成功', async () => {
    const monthly = site.plans.find((p) => p.interval === 'month')!
    const now = new Date().toISOString()
    const nextMonth = new Date(Date.now() + 30 * 86_400_000).toISOString()
    const twoMonths = new Date(Date.now() + 60 * 86_400_000).toISOString()
    // 场景 1：先通过真实订阅首单建立已支付订阅（此时全库无任何 pending 订单），然后新一期续费退款先到
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, created_at, updated_at)
         VALUES ('ord_sub_1', 'u1', 'stripe', ?, ?, ?, 'USD', 'pending', ?, ?)`,
      )
      .run(monthly.id, monthly.credits, monthly.priceCents, now, now)
    await processPaymentEvent(
      env,
      'stripe',
      {
        kind: 'paid',
        eventId: 'evt_paid_sub1',
        eventType: 'invoice.paid',
        orderId: 'ord_sub_1',
        providerOrderId: 'in_sub_1',
        providerPaymentId: 'pi_sub_1',
        paidAmount: (monthly.priceCents / 100).toFixed(2),
        paidCurrency: 'USD',
        paidAmountCents: monthly.priceCents,
        subscription: { providerSubscriptionId: 'psub_b5', periodStart: now, periodEnd: nextMonth },
      },
      '{}',
    )
    expect(balance()).toBe(monthly.credits)

    const earlyRenewalRefund = {
      kind: 'refunded' as const,
      eventId: 'evt_re_ren2',
      eventType: 'refund.updated',
      orderId: null,
      providerPaymentId: 'pi_sub_2',
      refundId: 're_sub_2',
      refundAmountCents: monthly.priceCents,
      originalAmountCents: null,
    }
    await expect(processPaymentEvent(env, 'stripe', earlyRenewalRefund, '{}')).rejects.toThrow(/refunded before payment/)
    expect(sqlite.prepare(`SELECT status FROM payment_events WHERE event_id = 'evt_re_ren2'`).get()).toEqual({ status: 'failed' })

    // 续费付款到达，创建第 2 期订单并入账
    await processPaymentEvent(
      env,
      'stripe',
      {
        kind: 'paid',
        eventId: 'evt_paid_ren2',
        eventType: 'invoice.paid',
        orderId: null,
        providerOrderId: 'in_sub_2',
        providerPaymentId: 'pi_sub_2',
        paidAmount: (monthly.priceCents / 100).toFixed(2),
        paidCurrency: 'USD',
        paidAmountCents: monthly.priceCents,
        subscription: { providerSubscriptionId: 'psub_b5', periodStart: nextMonth, periodEnd: twoMonths },
      },
      '{}',
    )
    expect(balance()).toBe(monthly.credits * 2)

    // 重放先前失败的续费退款：成功命中第 2 期订单并回收当期积分，不影响首单
    const replayedRen = await processPaymentEvent(env, 'stripe', earlyRenewalRefund, '{}')
    expect(replayedRen.status).toBe('processed')
    expect(balance()).toBe(monthly.credits)
    expect(sqlite.prepare(`SELECT status, refunded_amount_cents FROM orders WHERE provider_payment_id = 'pi_sub_2'`).get()).toEqual({
      status: 'refunded',
      refunded_amount_cents: monthly.priceCents,
    })

    // 场景 2：无订阅记录但存在 failed 且无支付凭证的订单，乱序退款先到也不记 ignored
    sqlite.prepare('DELETE FROM subscriptions').run()
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, created_at, updated_at)
         VALUES ('ord_fail_rec', 'u1', 'dodo', 'starter', 6, 499, 'USD', 'failed', ?, ?)`,
      )
      .run(now, now)
    const earlyDodoRefund = {
      kind: 'refunded' as const,
      eventId: 'evt_dodo_re_early',
      eventType: 'refund.succeeded',
      orderId: null,
      providerPaymentId: 'pay_dodo_rec',
      refundId: 'ref_dodo_rec',
      refundAmountCents: 499,
      originalAmountCents: null,
    }
    await expect(processPaymentEvent(env, 'dodo', earlyDodoRefund, '{}')).rejects.toThrow(/refunded before payment/)
    expect(sqlite.prepare(`SELECT status FROM payment_events WHERE event_id = 'evt_dodo_re_early'`).get()).toEqual({ status: 'failed' })
  })

  it('P0-3 扩展：applySubscriptionState 连续乐观锁冲突耗尽时抛错记 failed 不误判 ignored，重放后成功终止且停止补发', async () => {
    const yearly = site.plans.find((p) => p.interval === 'year')!
    const db = env.DB
    const start = '2026-06-01T00:00:00.000Z'
    const end = '2027-06-01T00:00:00.000Z'
    sqlite
      .prepare(
        `INSERT INTO orders (id, user_id, provider, package_id, credits, amount_cents, currency, status, created_at, updated_at)
         VALUES ('ord_yr_cas', 'u1', 'waffo', ?, ?, ?, 'USD', 'pending', ?, ?)`,
      )
      .run(yearly.id, yearly.credits, yearly.priceCents, start, start)
    await processPaymentEvent(
      env,
      'waffo',
      {
        kind: 'paid',
        eventId: 'evt_yr_cas_paid',
        eventType: 'subscription.payment_succeeded',
        orderId: 'ord_yr_cas',
        providerOrderId: 'wsub_cas',
        providerPaymentId: 'wpay_cas_1',
        paidAmount: (yearly.priceCents / 100).toFixed(2),
        paidCurrency: 'USD',
        paidAmountCents: yearly.priceCents,
        subscription: { providerSubscriptionId: 'wsub_cas', periodStart: start, periodEnd: end },
      },
      '{}',
    )

    const cancelEvent = {
      kind: 'subscription' as const,
      eventId: 'evt_yr_cas_cancel',
      eventType: 'subscription.canceled',
      orderId: null,
      providerSubscriptionId: 'wsub_cas',
      status: 'canceled' as const,
      cancelAtPeriodEnd: true,
      periodStart: null,
      periodEnd: null,
      occurredAt: new Date().toISOString(),
      productId: null,
      planId: null,
      providerCustomerId: null,
      site: null,
    }

    // 连续 4 次在 applySubscriptionState 的 UPDATE 提交前推进 grants_done（模拟 Cron 补发并发冲突）
    let conflicts = 0
    const raceEnv = {
      ...env,
      DB: new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === 'batch') {
            return async (stmts: D1PreparedStatement[]) => {
              if (conflicts < 4) {
                conflicts += 1
                // 直接推进 grants_done 模拟并发 grantDueSubscriptions 提交
                sqlite.prepare(`UPDATE subscriptions SET grants_done = grants_done + 1 WHERE provider_subscription_id = 'wsub_cas'`).run()
              }
              return target.batch(stmts)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      }),
    }

    await expect(processPaymentEvent(raceEnv, 'waffo', cancelEvent, '{}')).rejects.toThrow(/subscription state concurrent update conflict/)
    expect(sqlite.prepare(`SELECT status FROM payment_events WHERE event_id = 'evt_yr_cas_cancel'`).get()).toEqual({ status: 'failed' })
    expect(sqlite.prepare(`SELECT status FROM subscriptions WHERE provider_subscription_id = 'wsub_cas'`).get()).toEqual({ status: 'active' })

    // 支付商重放同一终止事件：无冲突后成功终止，next_grant_at 清空，后续补发不再发放积分
    const replayed = await processPaymentEvent(env, 'waffo', cancelEvent, '{}')
    expect(replayed).toMatchObject({ status: 'processed', orderId: 'ord_yr_cas' })
    expect(sqlite.prepare(`SELECT status, next_grant_at FROM subscriptions WHERE provider_subscription_id = 'wsub_cas'`).get()).toEqual({
      status: 'canceled',
      next_grant_at: null,
    })
    const balBeforeCron = balance()
    expect(await grantDueSubscriptions(env)).toEqual({ checked: 0, granted: 0 })
    expect(balance()).toBe(balBeforeCron)
  })
})
