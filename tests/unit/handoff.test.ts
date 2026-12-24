import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { handoffRoutes } from '../../src/server/handoff'
import { expiredHandoffKeys, sweepHandoff } from '../../src/server/retention'
import { ApiError } from '../../src/server/util'

const NOW = Date.parse('2026-10-31T12:00:00Z')
const minutesAgo = (n: number) => new Date(NOW - n * 60_000)

describe('手机传图中转对象的清理', () => {
  it('只选出上传超过 1 小时的对象', () => {
    const objects = [
      { key: 'handoff/a/pending', uploaded: minutesAgo(61) },
      { key: 'handoff/b/photo', uploaded: minutesAgo(59) },
      { key: 'handoff/c/taken', uploaded: minutesAgo(180) },
    ]
    expect(expiredHandoffKeys(objects, NOW)).toEqual(['handoff/a/pending', 'handoff/c/taken'])
  })

  it('分页列出所有对象，只删过期的', async () => {
    const pages = [
      { objects: [{ key: 'handoff/a/photo', uploaded: minutesAgo(90) }, { key: 'handoff/b/photo', uploaded: minutesAgo(5) }], truncated: true, cursor: 'next' },
      { objects: [{ key: 'handoff/c/pending', uploaded: minutesAgo(70) }], truncated: false },
    ]
    const deleted: string[] = []
    const seen: Array<{ prefix?: string; cursor?: string }> = []
    const env = {
      MEDIA: {
        list: async (options: { prefix?: string; cursor?: string }) => {
          seen.push(options)
          return pages[options.cursor ? 1 : 0]
        },
        delete: async (keys: string[]) => void deleted.push(...keys),
      },
    } as unknown as Env
    expect(await sweepHandoff(env, NOW)).toBe(2)
    expect(deleted).toEqual(['handoff/a/photo', 'handoff/c/pending'])
    expect(seen.map((s) => s.prefix)).toEqual(['handoff/', 'handoff/'])
  })

  it('POST /take 走 PUBLIC_LIMITER 按客户端 IP 限流，超限返回 429 且不读 R2', async () => {
    const app = new Hono()
      .onError((err, c) => (err instanceof ApiError ? c.json({ error: err.code }, err.status as 429) : c.text('err', 500)))
      .route('/api/handoff', handoffRoutes)
    const get = vi.fn(async () => null)
    const limit = vi.fn(async () => ({ success: false }))
    const response = await app.request(
      '/api/handoff/take',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.9' },
        body: JSON.stringify({ token: 'a'.repeat(32) }),
      },
      { PUBLIC_LIMITER: { limit }, MEDIA: { get } } as unknown as Env,
    )
    expect(response.status).toBe(429)
    expect(limit).toHaveBeenCalledWith({ key: 'handoff-take:198.51.100.9' })
    expect(get).not.toHaveBeenCalled()
  })

  it('拆分上传令牌与取图令牌：仅有二维码 token 无法调 /take，且并发 /take 仅首次成功', async () => {
    const store = new Map<string, { bytes: Uint8Array; httpMetadata?: Record<string, string>; customMetadata?: Record<string, string> }>()
    const media = {
      head: async (key: string) => {
        const entry = store.get(key)
        return entry ? { customMetadata: entry.customMetadata, httpMetadata: entry.httpMetadata } : null
      },
      get: async (key: string) => {
        const entry = store.get(key)
        if (!entry) return null
        return {
          customMetadata: entry.customMetadata,
          httpMetadata: entry.httpMetadata,
          arrayBuffer: async () => entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength),
        }
      },
      put: async (
        key: string,
        value: Uint8Array,
        options?: { httpMetadata?: Record<string, string>; customMetadata?: Record<string, string>; onlyIf?: { etagDoesNotMatch?: string } },
      ) => {
        if (options?.onlyIf?.etagDoesNotMatch === '*' && store.has(key)) return null
        store.set(key, { bytes: value, httpMetadata: options?.httpMetadata, customMetadata: options?.customMetadata })
        return { key }
      },
      delete: async (key: string | string[]) => {
        for (const k of Array.isArray(key) ? key : [key]) store.delete(k)
      },
    }
    const app = new Hono()
      .onError((err, c) => (err instanceof ApiError ? c.json({ error: err.code }, err.status as 403) : c.text('err', 500)))
      .route('/api/handoff', handoffRoutes)
    const env = { MEDIA: media, APP_ENV: 'test' } as unknown as Env

    const created = await app.request('/api/handoff', { method: 'POST' }, env)
    expect(created.status).toBe(200)
    const cookie = created.headers.get('set-cookie')?.split(';')[0] ?? ''
    const { token, takeToken } = (await created.json()) as { token: string; takeToken: string }
    expect(takeToken).toBeTruthy()
    expect(takeToken).not.toBe(token)

    // 模拟已上传照片并沿用 pending 元数据
    const pendingKey = [...store.keys()].find((k) => k.endsWith('/pending'))!
    const photoKey = pendingKey.replace(/\/pending$/, '/photo')
    store.set(photoKey, { bytes: new Uint8Array([1, 2, 3]), httpMetadata: { contentType: 'image/jpeg' }, customMetadata: store.get(pendingKey)!.customMetadata })
    store.delete(pendingKey)

    // 仅持有二维码 token（缺 takeToken 或缺桌面 cookie）被拒绝 403
    const badNoTake = await app.request(
      '/api/handoff/take',
      { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ token }) },
      env,
    )
    expect(badNoTake.status).toBe(403)
    const badNoCookie = await app.request(
      '/api/handoff/take',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, takeToken }) },
      env,
    )
    expect(badNoCookie.status).toBe(403)

    // 正确凭证并发两次 /take：仅一个 200，另一个 410
    const req = () =>
      app.request(
        '/api/handoff/take',
        { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ token, takeToken }) },
        env,
      )
    const [r1, r2] = await Promise.all([req(), req()])
    expect([r1.status, r2.status].sort()).toEqual([200, 410])

    // B7：缺少 takeHash/sidHash 的旧版存量对象直接按过期拒绝 410，不退回无鉴权放行
    const legacyToken = 'L'.repeat(32)
    const legacyHash = await (await import('#/server/util')).sha256Hex(legacyToken)
    store.set(`handoff/${legacyHash}/photo`, {
      bytes: new Uint8Array([9, 8, 7]),
      httpMetadata: { contentType: 'image/jpeg' },
      customMetadata: { expiresAt: String(Date.now() + 60_000) },
    })
    const legacyRes = await app.request(
      '/api/handoff/take',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: legacyToken }) },
      env,
    )
    expect(legacyRes.status).toBe(410)
  })
})
