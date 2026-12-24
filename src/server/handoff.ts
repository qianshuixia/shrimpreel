import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { rateLimit, readJson } from './http'
import { readImageFile, readUploadForm } from './media'
import { HANDOFF_PREFIX } from './retention'
import type { AppContext } from './types'
import { ApiError, constantTimeEqual, isProduction, randomToken, sha256Hex } from './util'

// 扫码用手机传图：照片经 R2 中转回桌面浏览器，桌面再走正常的 selectFile → /api/uploads（审核在那一步）。
// 令牌权限拆分：
// - token（上传专用，放在二维码 URL fragment 里）：只能调用 /photo 上传一次
// - takeToken（取图专用，仅返回给桌面浏览器）+ HttpOnly Cookie（handoff_sid）：共同鉴权 /take，
//   即使第三方意外拿到二维码 token 也无法取走照片
// - 领取时通过 R2 onlyIf etagDoesNotMatch:'*' 原子写入 taken 标记，并发请求只有一个能读走对象
export const HANDOFF_TTL_MS = 10 * 60_000
const HANDOFF_SID_COOKIE = 'handoff_sid'

export const handoffRoutes = new Hono<AppContext>()

function clientIp(c: { req: { header: (name: string) => string | undefined } }) {
  return c.req.header('cf-connecting-ip') ?? 'local'
}

async function keysFor(token: unknown) {
  // 正常 token 是 43 个字符的 base64url；长度限制只是挡掉垃圾输入
  if (typeof token !== 'string' || !/^[\w-]{16,128}$/.test(token)) throw new ApiError(410, 'handoff_expired')
  const hash = await sha256Hex(token)
  return { pending: `${HANDOFF_PREFIX}${hash}/pending`, photo: `${HANDOFF_PREFIX}${hash}/photo`, taken: `${HANDOFF_PREFIX}${hash}/taken` }
}

function isNotExpired(meta: Record<string, string> | undefined) {
  return Number(meta?.expiresAt ?? 0) > Date.now()
}

async function verifyTakeAuth(
  meta: Record<string, string> | undefined,
  takeToken: unknown,
  cookieSid: string | undefined,
) {
  // 缺少认证元数据（如旧版存量会话）直接按过期失效，禁止退回无鉴权放行
  const expectedTake = meta?.takeHash
  const expectedSid = meta?.sidHash
  if (!expectedTake || !expectedSid) throw new ApiError(410, 'handoff_expired')
  if (typeof takeToken !== 'string' || !/^[\w-]{16,128}$/.test(takeToken)) throw new ApiError(403, 'forbidden')
  if (!cookieSid) throw new ApiError(403, 'forbidden')
  const [actualTake, actualSid] = await Promise.all([sha256Hex(takeToken), sha256Hex(cookieSid)])
  if (!constantTimeEqual(expectedTake, actualTake) || !constantTimeEqual(expectedSid, actualSid)) {
    throw new ApiError(403, 'forbidden')
  }
}

handoffRoutes.post('/', async (c) => {
  await rateLimit(c.env.UPLOAD_LIMITER, `handoff:${clientIp(c)}`)
  const token = randomToken()
  const takeToken = randomToken()
  const keys = await keysFor(token)
  const expiresAt = Date.now() + HANDOFF_TTL_MS

  // 绑定当前桌面浏览器会话 Cookie，防止跨浏览器盗取中转照片
  let sid = getCookie(c, HANDOFF_SID_COOKIE)
  if (!sid) {
    sid = randomToken()
    setCookie(c, HANDOFF_SID_COOKIE, sid, {
      httpOnly: true,
      secure: isProduction(c.env),
      sameSite: 'Strict',
      // 设为 /api/handoff，使同浏览器多面板/重生成二维码时均可读回并复用同一个 sid，避免互相覆盖失效
      path: '/api/handoff',
      maxAge: 3600,
    })
  }
  const [takeHash, sidHash] = await Promise.all([sha256Hex(takeToken), sha256Hex(sid)])
  await c.env.MEDIA.put(keys.pending, new Uint8Array(0), {
    customMetadata: { expiresAt: String(expiresAt), takeHash, sidHash },
  })
  c.header('Cache-Control', 'no-store')
  // expiresInMs 给倒计时用：客户端按本机时钟换算截止时间，不受本机和服务器的时钟差影响
  return c.json({ token, takeToken, expiresAt: new Date(expiresAt).toISOString(), expiresInMs: HANDOFF_TTL_MS })
})

handoffRoutes.post('/photo', async (c) => {
  await rateLimit(c.env.UPLOAD_LIMITER, `handoff:${clientIp(c)}`)
  const form = await readUploadForm(c)
  const keys = await keysFor(form?.get('token'))
  if ((await c.env.MEDIA.head(keys.photo)) || (await c.env.MEDIA.head(keys.taken))) throw new ApiError(409, 'handoff_used')
  const pendingHead = await c.env.MEDIA.head(keys.pending)
  if (!pendingHead || !isNotExpired(pendingHead.customMetadata) || !pendingHead.customMetadata?.takeHash || !pendingHead.customMetadata?.sidHash) {
    throw new ApiError(410, 'handoff_expired')
  }
  const { bytes, contentType } = await readImageFile(form)
  // etagDoesNotMatch '*'：只在对象不存在时写入，两台手机同时传同一个 token 时只有一个成功
  // 将 expiresAt、takeHash、sidHash 延续到 photo 对象，保证领取阶段仍校验 10 分钟 TTL 与桌面身份
  const stored = await c.env.MEDIA.put(keys.photo, bytes, {
    httpMetadata: { contentType },
    customMetadata: pendingHead.customMetadata,
    onlyIf: { etagDoesNotMatch: '*' },
  })
  if (!stored) throw new ApiError(409, 'handoff_used')
  await c.env.MEDIA.delete(keys.pending)
  return c.json({ ok: true }, 201)
})

// 桌面每 2 秒轮询一次，走 PUBLIC_LIMITER（每分钟 60 次）按 IP 限流，正常轮询约 30 次/分钟可放行，防恶意刷 R2 读配额
handoffRoutes.post('/take', async (c) => {
  await rateLimit(c.env.PUBLIC_LIMITER, `handoff-take:${clientIp(c)}`)
  const body = await readJson<{ token: string; takeToken?: string }>(c)
  const keys = await keysFor(body.token)
  const cookieSid = getCookie(c, HANDOFF_SID_COOKIE)
  c.header('Cache-Control', 'no-store')

  const photoHead = await c.env.MEDIA.head(keys.photo)
  if (photoHead) {
    await verifyTakeAuth(photoHead.customMetadata, body.takeToken, cookieSid)
    if (!isNotExpired(photoHead.customMetadata)) {
      await c.env.MEDIA.delete(keys.photo)
      throw new ApiError(410, 'handoff_expired')
    }
    // 先原子写入 taken 抢占所有权，并发 /take 请求中仅首次写入成功者能取走照片
    const claimed = await c.env.MEDIA.put(keys.taken, new Uint8Array(0), { onlyIf: { etagDoesNotMatch: '*' } })
    if (!claimed) throw new ApiError(410, 'handoff_expired')
    const object = await c.env.MEDIA.get(keys.photo)
    if (!object) throw new ApiError(410, 'handoff_expired')
    const bytes = await object.arrayBuffer()
    await c.env.MEDIA.delete(keys.photo)
    return c.body(bytes, 200, { 'Content-Type': object.httpMetadata?.contentType ?? 'application/octet-stream' })
  }
  const pendingHead = await c.env.MEDIA.head(keys.pending)
  if (pendingHead && isNotExpired(pendingHead.customMetadata)) {
    await verifyTakeAuth(pendingHead.customMetadata, body.takeToken, cookieSid)
    return c.body(null, 204)
  }
  throw new ApiError(410, 'handoff_expired')
})
