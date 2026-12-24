import { useRouterState } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { site } from '#/config/site'
import { api, errorCode } from '#/lib/api'
import { track } from '#/lib/attribution'
import { useLocale, useLocalePath } from '#/lib/i18n'
import { signInHref, useSession } from '#/lib/session'

const PENDING_PACK_KEY = 'checkout.pendingPack'
let lastReturnTrackAt = 0

export function readPendingCheckoutPack(): string | null {
  try {
    return sessionStorage.getItem(PENDING_PACK_KEY)
  } catch {
    return null
  }
}

export function clearPendingCheckoutPack() {
  try {
    sessionStorage.removeItem(PENDING_PACK_KEY)
  } catch {
    // 隐私模式下忽略
  }
}

// 价格页和生成器共用的下单逻辑：未登录时保留完整当前路径与所选套餐再跳登录，已登录 POST /api/checkout 后跳收银台；
// 监听 pageshow（bfcache 恢复）重置 pending 并提示未扣款，防止从收银台按返回键后按钮卡死
export function useCheckout() {
  const locale = useLocale()
  const lp = useLocalePath()
  const redirectTarget = useRouterState({
    select: (s) => `${s.location.pathname}${s.location.searchStr ?? ''}${s.location.hash ? `#${s.location.hash}` : ''}`,
  })
  const { user, config, loading } = useSession()
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [returnedFromCheckout, setReturnedFromCheckout] = useState(false)
  const [intendedPackId, setIntendedPackId] = useState<string | null>(null)

  // 登录后恢复之前选中的套餐高亮，便于直接续单
  useEffect(() => {
    if (!user) return
    const saved = readPendingCheckoutPack()
    if (saved) setIntendedPackId(saved)
  }, [user])

  // 仅当本实例刚跳转过外部收银台（pending !== null）后经浏览器返回恢复时，重置按钮并提示“如未完成付款则未扣款”
  useEffect(() => {
    const onPageShow = () => {
      if (pending === null) return
      setPending(null)
      setReturnedFromCheckout(true)
      const now = Date.now()
      if (now - lastReturnTrackAt > 1000) {
        lastReturnTrackAt = now
        track('checkout_return', {})
      }
    }
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
  }, [pending])

  // 后台暂停收款时所有人都看到说明；按钮只对管理员保持可点，便于验证
  const checkoutPaused = !!config?.notice.checkoutPaused
  const paused = checkoutPaused && user?.role !== 'admin'

  async function buy(packageId: string) {
    if (!user) {
      try {
        sessionStorage.setItem(PENDING_PACK_KEY, packageId)
      } catch {
        // 隐私模式下忽略
      }
      location.href = signInHref(config, redirectTarget, lp('/sign-in'))
      return
    }
    clearPendingCheckoutPack()
    setIntendedPackId(null)
    setReturnedFromCheckout(false)
    setError(null)
    setPending(packageId)
    const pack = site.packages.find((p) => p.id === packageId) ?? site.plans.find((p) => p.id === packageId)
    if (pack) {
      track('begin_checkout', {
        value: pack.priceCents / 100,
        currency: pack.currency,
        items: [{ item_id: pack.id, item_name: pack.id, quantity: 1 }],
      })
    }
    try {
      const data = await api<{ orderId: string; url: string }>('/api/checkout', { json: { packageId, locale } })
      location.href = data.url
    } catch (err) {
      setError(errorCode(err))
      setPending(null)
    }
  }

  return { buy, pending, error, checkoutPaused, paused, loading, returnedFromCheckout, intendedPackId }
}
