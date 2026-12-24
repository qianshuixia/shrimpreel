import { readFileSync } from 'node:fs'
import { devices, expect, test, type Page } from '@playwright/test'
import { STYLES, cheapestPackageCovering, defaultStyle, defaultStyleDuration, featuredStyle, formatPrice, site, styleDurations, styleLandingArticle, stylePhotoCount } from '../../src/config/site'
import { ORIGIN, PHOTO, SOLO_HOME, content, json, post, uniqueEmail } from './helpers'

const en = content.en
const DEFAULT_SOLO_DURATION = defaultStyleDuration(defaultStyle)
const OTHER_DURATION = site.durations.find((d) => d.id !== DEFAULT_SOLO_DURATION.id)!

// 水合完成的标志：会话加载完，CTA 出现
async function ready(page: Page) {
  await expect(page.getByTestId('generator-sign-up').or(page.getByTestId('generate')).or(page.getByTestId('generator-buy'))).toBeVisible()
}

test('访客草稿跨登录和付款保留：照片、风格、时长、授权都恢复，生成开始后草稿清除', async ({ page }) => {
  expect(OTHER_DURATION.id, '本用例选一个非默认时长以验证跨跳转恢复').not.toBe(DEFAULT_SOLO_DURATION.id)
  // 换成另一个按全站时长计费的单人风格（双人风格要两张照片、时长另算）
  const otherStyle = STYLES.find((s) => s !== defaultStyle && stylePhotoCount(s) === 1 && !s.durations) ?? null
  const cheapest = cheapestPackageCovering(OTHER_DURATION.credits)!

  await page.goto(SOLO_HOME)
  await ready(page)
  await page.getByTestId('photo-input').setInputFiles(PHOTO)
  await expect(page.getByText(en.generator.uploaded)).toBeVisible()
  if (otherStyle) await page.getByTestId(`style-${otherStyle.id}`).click()
  await page.getByTestId(`duration-${OTHER_DURATION.id}`).click()
  await page.getByTestId('consent').check()
  await expect(page.getByTestId('generator-draft-kept')).toHaveText(en.generator.draftKept)
  await expect(page.getByTestId('generator-guest-price')).toHaveText(
    en.generator.guestPrice(OTHER_DURATION.credits, formatPrice(cheapest.priceCents, cheapest.currency)),
  )

  // 草稿写入 IndexedDB 是异步的，确认最后一次改动（授权勾选）已写入后再整页跳转
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            const open = indexedDB.open('photo-draft')
            open.onerror = () => resolve(false)
            open.onsuccess = () => {
              const db = open.result
              if (!db.objectStoreNames.contains('draft')) {
                db.close()
                return resolve(false)
              }
              const get = db.transaction('draft').objectStore('draft').get('current')
              get.onsuccess = () => {
                const d = get.result as { consent?: boolean } | undefined
                db.close()
                resolve(d?.consent === true)
              }
            }
          }),
      ),
    )
    .toBe(true)

  // 本地没有 Google 配置：CTA 指向本地登录页，登录后回到原首页地址（保留 ?style= 参数）
  await page.getByTestId('generator-sign-up').click()
  await expect(page).toHaveURL(/\/sign-in/)
  await page.getByTestId('dev-email').fill(uniqueEmail('draft'))
  await page.getByTestId('dev-login').click()
  await expect(page).toHaveURL(`${ORIGIN}${SOLO_HOME}`)

  const generator = page.getByTestId('generator')
  await expect(page.getByTestId('generator-buy')).toBeVisible()
  await expect(generator.getByText(en.generator.uploaded)).toBeVisible()
  await expect(page.getByTestId('consent')).toBeChecked()
  await expect(page.getByTestId(`duration-${OTHER_DURATION.id}`)).toHaveAttribute('aria-checked', 'true')
  if (otherStyle) await expect(page.getByTestId(`style-${otherStyle.id}`)).toHaveAttribute('aria-checked', 'true')

  // 余额不足：就地买包，付完回到 /#create，照片仍在
  await expect(page.getByTestId('generator-buy')).toHaveText(en.generator.ctaBuyPack(cheapest.credits, formatPrice(cheapest.priceCents, cheapest.currency)))
  await page.getByTestId('generator-buy').click()
  await expect(page.getByTestId('mock-checkout')).toBeVisible()
  await page.getByTestId('mock-pay').click()
  await expect(page.getByTestId('checkout-result')).toHaveAttribute('data-status', 'paid')
  await page.getByTestId('checkout-result').locator('a[href$="#create"]').click()
  await expect(page.getByTestId('generate')).toBeEnabled()
  await expect(generator.getByText(en.generator.uploaded)).toBeVisible()
  await expect(page.getByTestId(`duration-${OTHER_DURATION.id}`)).toHaveAttribute('aria-checked', 'true')

  await page.getByTestId('generate').click()
  await expect(page.getByTestId('generation-status')).toHaveAttribute('data-status', 'succeeded', { timeout: 60_000 })

  // 生成已开始：草稿清除，重新打开后没有照片（URL 已不带 style，回到单人风格再看上传区）
  await page.goto(SOLO_HOME)
  await ready(page)
  await expect(page.getByTestId('generator').getByText(en.generator.dropTitle)).toBeVisible()
  await expect(page.getByText(en.generator.uploaded)).toBeHidden()
})

test('默认时长与收银台取消重进：首次单人用配置默认档、手动选档和双人固定档保留、取消后重进草稿不丢', async ({ page }) => {
  const defaultPack = cheapestPackageCovering(DEFAULT_SOLO_DURATION.credits)!
  const otherPack = cheapestPackageCovering(OTHER_DURATION.credits)!
  const duoStyle = STYLES.find((s) => stylePhotoCount(s) === 2) ?? null

  // 1. 无草稿直接进入单人入口：默认选中 defaultStyleDuration(defaultStyle)，价格跟随所选档
  await page.goto(SOLO_HOME)
  await ready(page)
  await expect(page.getByTestId(`duration-${DEFAULT_SOLO_DURATION.id}`)).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('generator-guest-price')).toHaveText(
    en.generator.guestPrice(DEFAULT_SOLO_DURATION.credits, formatPrice(defaultPack.priceCents, defaultPack.currency)),
  )

  // 2. 若站点有双人风格：从默认首页切到单人首次落默认档，双人保持固定时长，手动选档经双人切回单人仍保留
  if (duoStyle) {
    const duoDuration = defaultStyleDuration(duoStyle)
    const duoPack = cheapestPackageCovering(duoDuration.credits)!
    await page.goto('/')
    await ready(page)
    await page.getByTestId(`style-${duoStyle.id}`).click()
    await expect(page.getByTestId(`duration-${duoDuration.id}`)).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByTestId('generator-guest-price')).toHaveText(
      en.generator.guestPrice(duoDuration.credits, formatPrice(duoPack.priceCents, duoPack.currency)),
    )
    // 首次从双人切到单人：命中默认单人档（如 6s / $4.99）
    await page.getByTestId(`style-${defaultStyle.id}`).click()
    await expect(page.getByTestId(`duration-${DEFAULT_SOLO_DURATION.id}`)).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByTestId('generator-guest-price')).toHaveText(
      en.generator.guestPrice(DEFAULT_SOLO_DURATION.credits, formatPrice(defaultPack.priceCents, defaultPack.currency)),
    )
    // 手动改选其他时长，经双人切回单人后仍保留手动选档
    await page.getByTestId(`duration-${OTHER_DURATION.id}`).click()
    await expect(page.getByTestId(`duration-${OTHER_DURATION.id}`)).toHaveAttribute('aria-checked', 'true')
    await page.getByTestId(`style-${duoStyle.id}`).click()
    await expect(page.getByTestId(`duration-${duoDuration.id}`)).toHaveAttribute('aria-checked', 'true')
    await page.getByTestId(`style-${defaultStyle.id}`).click()
    await expect(page.getByTestId(`duration-${OTHER_DURATION.id}`)).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByTestId('generator-guest-price')).toHaveText(
      en.generator.guestPrice(OTHER_DURATION.credits, formatPrice(otherPack.priceCents, otherPack.currency)),
    )
  }

  // 3. 已有草稿优先级高于默认时长 + 收银台未付放弃 / 失败后重进草稿仍在
  await page.goto(SOLO_HOME)
  await ready(page)
  await page.getByTestId('photo-input').setInputFiles(PHOTO)
  await expect(page.getByText(en.generator.uploaded)).toBeVisible()
  await page.getByTestId(`duration-${OTHER_DURATION.id}`).click()
  await page.getByTestId('consent').check()
  await expect
    .poll(() =>
      page.evaluate(
        (expectedDuration) =>
          new Promise<boolean>((resolve) => {
            const open = indexedDB.open('photo-draft')
            open.onerror = () => resolve(false)
            open.onsuccess = () => {
              const db = open.result
              if (!db.objectStoreNames.contains('draft')) {
                db.close()
                return resolve(false)
              }
              const get = db.transaction('draft').objectStore('draft').get('current')
              get.onsuccess = () => {
                const d = get.result as { durationId?: string; consent?: boolean } | undefined
                db.close()
                resolve(d?.durationId === expectedDuration && d?.consent === true)
              }
            }
          }),
        OTHER_DURATION.id,
      ),
    )
    .toBe(true)

  // 登录回到原页面（保留 ?style=）：草稿优先恢复单人风格与手动选档，不被默认档覆盖
  await page.getByTestId('generator-sign-up').click()
  await expect(page).toHaveURL(/\/sign-in/)
  await page.getByTestId('dev-email').fill(uniqueEmail('cancel-reenter'))
  await page.getByTestId('dev-login').click()
  await expect(page).toHaveURL(`${ORIGIN}${SOLO_HOME}`)
  if (STYLES.length > 1) await expect(page.getByTestId(`style-${defaultStyle.id}`)).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId(`duration-${OTHER_DURATION.id}`)).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('generator-buy')).toHaveText(
    en.generator.ctaBuyPack(otherPack.credits, formatPrice(otherPack.priceCents, otherPack.currency)),
  )

  // 进入收银台后放弃付款直接返回首页：草稿仍在
  await page.getByTestId('generator-buy').click()
  await expect(page.getByTestId('mock-checkout')).toBeVisible()
  await page.goto('/')
  await ready(page)
  await expect(page.getByTestId(`duration-${OTHER_DURATION.id}`)).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('generator').getByText(en.generator.uploaded)).toBeVisible()

  // 再次进入收银台模拟失败，回到首页后草稿仍在，仍可重试付款并回跳生成
  await page.getByTestId('generator-buy').click()
  await expect(page.getByTestId('mock-checkout')).toBeVisible()
  await page.getByTestId('mock-fail').click()
  await expect(page.getByTestId('checkout-result')).toHaveAttribute('data-status', 'failed')
  await page.goto('/')
  await ready(page)
  await expect(page.getByTestId(`duration-${OTHER_DURATION.id}`)).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('generator').getByText(en.generator.uploaded)).toBeVisible()
  expect(styleDurations(defaultStyle).length).toBeGreaterThan(1)
})

test('扫码用手机上传：手机传图后桌面面板关闭并选中照片，同一二维码不能再用；手机视口不显示入口', async ({ page, browser }) => {
  await page.goto('/')
  await ready(page)
  await page.getByTestId('phone-upload-open').click()
  await expect(page.getByTestId('phone-upload-panel')).toBeVisible()
  await expect(page.getByTestId('phone-upload-qr')).toBeVisible()
  const link = (await page.getByTestId('phone-upload-link').getAttribute('href'))!
  expect(link).toMatch(new RegExp(`^${ORIGIN}/phone-upload#[\\w-]{20,}$`))

  const phone = await browser.newContext({
    ...devices['Pixel 7'],
    storageState: { cookies: [], origins: [{ origin: ORIGIN, localStorage: [{ name: 'consent.analytics', value: 'denied' }] }] },
  })
  try {
    const mobile = await phone.newPage()
    await mobile.goto(`${ORIGIN}/`)
    await ready(mobile)
    await expect(mobile.getByTestId('phone-upload-open')).toBeHidden()

    await mobile.goto(link)
    await mobile.getByTestId('phone-upload-input').setInputFiles(PHOTO)
    await expect(mobile.getByTestId('phone-upload-done')).toHaveText(en.phoneUpload.done)

    // 桌面 2 秒轮询一次：面板关闭，照片已选
    await expect(page.getByTestId('phone-upload-panel')).toBeHidden({ timeout: 15_000 })
    await expect(page.getByTestId('generator').getByText(en.generator.uploaded)).toBeVisible()

    // 已被取走的二维码再传：已用过
    const again = await phone.newPage()
    await again.goto(link)
    await again.getByTestId('phone-upload-input').setInputFiles(PHOTO)
    await expect(again.getByRole('alert')).toHaveText(en.errors.handoff_used!)
  } finally {
    await phone.close()
  }
})

test('手机上传页：没有 token 提示扫码；格式不对在手机上就被拦下', async ({ page }) => {
  await page.goto('/phone-upload')
  await expect(page.getByTestId('phone-upload-no-token')).toHaveText(en.phoneUpload.noToken)
  await page.goto('/phone-upload#sometoken-sometoken-1234')
  await page.reload() // 只改 fragment 是同文档跳转，不会重新读 token
  await page.getByTestId('phone-upload-input').setInputFiles({ name: 'a.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a') })
  await expect(page.getByRole('alert')).toHaveText(en.errors.unsupported_file_type!)
})

test('手机传图接口边界：未知 token、伪装成图片的文本、一次性取走', async ({ request }) => {
  const photo = readFileSync(PHOTO)
  const jpeg = { name: 'p.jpg', mimeType: 'image/jpeg', buffer: photo }
  const unknown = 'A'.repeat(43)
  const send = (token: string, file: { name: string; mimeType: string; buffer: Buffer }) =>
    request.post('/api/handoff/photo', { headers: { origin: ORIGIN }, multipart: { token, file } })
  const take = (token: string, takeToken?: string) => post(request, '/api/handoff/take', takeToken ? { token, takeToken } : { token })

  expect((await send(unknown, jpeg)).status()).toBe(410)
  const missing = await take(unknown)
  expect(missing.status()).toBe(410)
  expect((await missing.json()).error).toBe('handoff_expired')
  expect((await take('x')).status()).toBe(410)

  const created = await json<{ token: string; takeToken: string; expiresAt: string; expiresInMs: number }>(post(request, '/api/handoff'))
  expect(Date.parse(created.expiresAt) - Date.now()).toBeGreaterThan(9 * 60_000)
  expect(created.expiresInMs).toBe(10 * 60_000)
  // 缺少 takeToken 时被拒绝（二维码 token 不能直接取图）
  expect((await take(created.token)).status()).toBe(403)
  // 还在等待
  expect((await take(created.token, created.takeToken)).status()).toBe(204)

  // 文本冒充 JPEG：按文件头判断，拒绝；二维码仍可用
  const fake = await send(created.token, { name: 'p.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('not an image at all') })
  expect(fake.status()).toBe(415)
  expect((await take(created.token, created.takeToken)).status()).toBe(204)

  expect((await send(created.token, jpeg)).status()).toBe(201)
  // 同一 token 不能传第二张
  expect((await send(created.token, jpeg)).status()).toBe(409)

  const taken = await take(created.token, created.takeToken)
  expect(taken.status()).toBe(200)
  expect(taken.headers()['content-type']).toBe('image/jpeg')
  expect(taken.headers()['cache-control']).toBe('no-store')
  expect((await taken.body()).equals(photo)).toBe(true)
  // 一次性：取走后再取 410，再传仍是“已用过”
  expect((await take(created.token, created.takeToken)).status()).toBe(410)
  expect((await send(created.token, jpeg)).status()).toBe(409)
})

test('草稿风格同步与防二次催付：落地页覆盖旧草稿并跨登录保留、无图切双人回退单人付款不再催付、落地页无图切双人跨登录保留', async ({ browser }) => {
  const duoStyle = STYLES.find((s) => stylePhotoCount(s) === 2)
  const otherSolo = STYLES.find((s) => s.id !== featuredStyle.id && stylePhotoCount(s) === 1)
  const otherLanding = otherSolo ? styleLandingArticle(otherSolo.id) : undefined
  test.skip(!duoStyle || !otherSolo || !otherLanding, '仅多风格含双人与单人落地页的站点运行')

  const pollDraftStyle = async (page: Page, expectedStyleId: string) => {
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            new Promise<string | null>((resolve) => {
              const open = indexedDB.open('photo-draft')
              open.onerror = () => resolve(null)
              open.onsuccess = () => {
                const db = open.result
                if (!db.objectStoreNames.contains('draft')) {
                  db.close()
                  return resolve(null)
                }
                const get = db.transaction('draft').objectStore('draft').get('current')
                get.onsuccess = () => {
                  const d = get.result as { styleId?: string } | undefined
                  db.close()
                  resolve(d?.styleId ?? null)
                }
              }
            }),
        ),
      )
      .toBe(expectedStyleId)
  }

  // 路径 1：已有默认单人照片草稿 -> 打开另一单人落地页 -> 不操作直接登录 -> 回来仍是落地页风格
  const ctx1 = await browser.newContext()
  try {
    const page = await ctx1.newPage()
    await page.goto('/')
    await ready(page)
    await page.getByTestId('photo-input').setInputFiles(PHOTO)
    await expect(page.getByText(en.generator.uploaded)).toBeVisible()
    await pollDraftStyle(page, featuredStyle.id)

    await page.goto(`/${otherLanding!.slug}`)
    await ready(page)
    await expect(page.getByTestId(`style-${otherSolo!.id}`)).toHaveAttribute('aria-checked', 'true')
    await pollDraftStyle(page, otherSolo!.id)

    await page.getByTestId('generator-sign-up').click()
    await expect(page).toHaveURL(/\/sign-in/)
    await page.getByTestId('dev-email').fill(uniqueEmail('draft-sync-1'))
    await page.getByTestId('dev-login').click()
    await expect(page).toHaveURL(`${ORIGIN}/${otherLanding!.slug}`)
    await ready(page)
    await expect(page.getByTestId(`style-${otherSolo!.id}`)).toHaveAttribute('aria-checked', 'true')
  } finally {
    await ctx1.close()
  }

  // 路径 2：首页无图点双人标签 -> 登录恢复双人 -> 点 Hero 单人标签切回单人 6s -> 买最低单人包回 /#create 不再要求买双人包
  const ctx2 = await browser.newContext()
  try {
    const page = await ctx2.newPage()
    await page.goto('/')
    await ready(page)
    await page.getByTestId(`hero-tab-${duoStyle!.id}`).click()
    await expect(page.getByTestId(`style-${duoStyle!.id}`)).toHaveAttribute('aria-checked', 'true')
    await pollDraftStyle(page, duoStyle!.id)

    await page.getByTestId('generator-sign-up').click()
    await expect(page).toHaveURL(/\/sign-in/)
    await page.getByTestId('dev-email').fill(uniqueEmail('draft-sync-2'))
    await page.getByTestId('dev-login').click()
    await expect(page).toHaveURL(`${ORIGIN}/`)
    await ready(page)
    await expect(page.getByTestId(`style-${duoStyle!.id}`)).toHaveAttribute('aria-checked', 'true')

    // 点 Hero 标签改回单人默认档，草稿必须同步更新
    await page.getByTestId(`hero-tab-${featuredStyle.id}`).click()
    await expect(page.getByTestId(`style-${featuredStyle.id}`)).toHaveAttribute('aria-checked', 'true')
    await pollDraftStyle(page, featuredStyle.id)

    // 买单人 6s 最低包 -> 付款成功点回 /#create -> 保持单人且按钮是生成（而非再次催付）
    await page.getByTestId('generator-buy').click()
    await expect(page.getByTestId('mock-checkout')).toBeVisible()
    await page.getByTestId('mock-pay').click()
    await expect(page.getByTestId('checkout-result')).toHaveAttribute('data-status', 'paid')
    await page.getByTestId('checkout-result').locator('a[href$="#create"]').click()
    await ready(page)
    await expect(page.getByTestId(`style-${featuredStyle.id}`)).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByTestId('generate')).toBeVisible()
    await expect(page.getByTestId('generator-buy')).toBeHidden()
  } finally {
    await ctx2.close()
  }

  // 路径 3：落地页无照片改选双人 -> 登录回来仍保持双人
  const ctx3 = await browser.newContext()
  try {
    const page = await ctx3.newPage()
    await page.goto(`/${otherLanding!.slug}`)
    await ready(page)
    await page.getByTestId(`style-${duoStyle!.id}`).click()
    await expect(page.getByTestId(`style-${duoStyle!.id}`)).toHaveAttribute('aria-checked', 'true')
    await pollDraftStyle(page, duoStyle!.id)

    await page.getByTestId('generator-sign-up').click()
    await expect(page).toHaveURL(/\/sign-in/)
    await page.getByTestId('dev-email').fill(uniqueEmail('draft-sync-3'))
    await page.getByTestId('dev-login').click()
    await expect(page).toHaveURL(`${ORIGIN}/${otherLanding!.slug}`)
    await ready(page)
    await expect(page.getByTestId(`style-${duoStyle!.id}`)).toHaveAttribute('aria-checked', 'true')
  } finally {
    await ctx3.close()
  }
})
