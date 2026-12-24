import { useRouterState } from '@tanstack/react-router'
import { CircleAlert, CircleCheck, Download, Share2, Smartphone, Upload } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  DISPLAY_STYLES,
  STYLES,
  cheapestPackageCovering,
  defaultStyleDuration,
  featuredStyle,
  findStyle,
  formatPrice,
  site,
  styleDurations,
  stylePhotoCount,
} from '#/config/site'
import { api, errorCode, isActiveGeneration, type Generation } from '#/lib/api'
import { track } from '#/lib/attribution'
import { useCheckout } from '#/lib/checkout'
import { useContent, useLocale, useLocalePath } from '#/lib/i18n'
import { clearDraft, loadDraft, saveDraft } from '#/lib/photo-draft'
import { preparePhoto } from '#/lib/prepare-photo'
import { signInHref, useSession } from '#/lib/session'
import { captureSharePoster } from '#/lib/share-poster'
import { PhoneUploadPanel } from './PhoneUploadPanel'
import { AiBadge, ErrorText, GoogleIcon, LocalLink, Spinner, formatDate } from './ui'

type Photo = { file: File; previewUrl: string; uploadId: string | null; uploadFailed?: boolean }
type Slot = 0 | 1
type Photos = [Photo | null, Photo | null]

const POLL_MS = 3000

function newClientRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

// styleId / onStyleChange：首页把风格状态提到外面，让 hero 标签和生成器同步；不传时生成器自己管
// explicitStyle：为 true 表示由 URL ?style= 或风格落地页显式指定了风格，余额兜底不得将其改回单人风格
export function Generator({
  styleId: controlledStyleId,
  onStyleChange,
  explicitStyle = false,
}: {
  styleId?: string
  onStyleChange?: (id: string) => void
  explicitStyle?: boolean
} = {}) {
  const c = useContent()
  const g = c.generator
  const lp = useLocalePath()
  const locale = useLocale()
  const redirectTarget = useRouterState({
    select: (s) => `${s.location.pathname}${s.location.searchStr ?? ''}${s.location.hash ? `#${s.location.hash}` : ''}`,
  })
  const hasExplicitStyleSearch = useRouterState({
    select: (s) => new URLSearchParams(s.location.searchStr ?? '').has('style'),
  })
  const isExplicitStyle = explicitStyle || hasExplicitStyleSearch
  const { user, config, loading, refresh } = useSession()
  // 两个照片槽：第 1 槽 = 源视频左边的人（单人风格只用它），第 2 槽 = 右边的人；切回单人风格时第 2 槽保留在状态里但被忽略
  const [photos, setPhotos] = useState<Photos>([null, null])
  const [preparingSlot, setPreparingSlot] = useState<Slot | null>(null)
  const [uploading, setUploading] = useState(0)
  const [ownStyleId, setOwnStyleId] = useState<string>(featuredStyle.id)
  const styleId = controlledStyleId ?? ownStyleId
  const selectStyle = onStyleChange ?? setOwnStyleId
  const currentStyle = findStyle(styleId) ?? featuredStyle
  const need = stylePhotoCount(currentStyle)
  const styleDurationList = styleDurations(currentStyle)
  const [durationId, setDurationId] = useState<string>(() => defaultStyleDuration(currentStyle).id)
  const [consent, setConsent] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [generation, setGeneration] = useState<Generation | null>(null)
  const [phoneOpen, setPhoneOpen] = useState(false)
  const [draftSaved, setDraftSaved] = useState(false)
  const rootRef = useRef<HTMLElement>(null)
  const photosRef = useRef<Photos>([null, null])
  photosRef.current = photos
  const photo = photos[0]
  const anyPhoto = photos[0] !== null || photos[1] !== null
  // 当前风格需要的照片都已选好
  const photosReady = photos.slice(0, need).every((p) => p !== null)
  // 最近一次写进草稿的内容：恢复草稿后不重复写（否则每次访问都会把 24 小时重新计时），生成成功后不再写
  const draftRef = useRef<{ file: File | null; file2: File | null; styleId: string; durationId: string; consent: boolean } | null>(null)
  const draftClearedRef = useRef<File | null>(null)
  const draftLoadedRef = useRef(false)
  // 初始挂载时的风格与全入口手动交互标记（覆盖生成器风格卡、外部 Hero 标签、样片“制作同款”、时长选择）
  const initialStyleRef = useRef<string>(styleId)
  const userTouchedRef = useRef(false)
  // 余额兜底仅对每个已登录用户首次加载时执行一次，防止用户随后点击 12s/18s 或切换双人风格时被弹回
  const autoAdjustedUserRef = useRef<string | null>(null)
  // 区分程序内部切换（草稿恢复 / 余额兜底）与用户主动切换，防止 style_selected 埋点多计
  const suppressStyleTrackRef = useRef<string | null>(null)
  const lastTrackedStyleRef = useRef<string>(styleId)
  // 同一组生成请求的客户端幂等键：网络丢包后重试复用，改变照片/风格/时长或成功后重置
  const clientRequestIdRef = useRef<string | null>(null)
  // 用户手动选过（或草稿恢复出）的多档时长偏好：经双人固定档切回单人时保留手动选择，首次切到单人用默认档
  const preferredDurationRef = useRef<string | null>(null)
  // 草稿异步恢复且跨风格时暂存目标时长，避免 styleId 变化 effect 抢先回落到默认档
  const draftTargetRef = useRef<{ styleId: string; durationId: string } | null>(null)
  const paywallTrackedRef = useRef<string | null>(null)

  const checkout = useCheckout()
  const duration =
    (draftTargetRef.current?.styleId === currentStyle.id
      ? styleDurationList.find((d) => d.id === draftTargetRef.current!.durationId)
      : undefined) ??
    styleDurationList.find((d) => d.id === durationId) ??
    (preferredDurationRef.current ? styleDurationList.find((d) => d.id === preferredDurationRef.current) : undefined) ??
    defaultStyleDuration(currentStyle)
  const shortfall = user ? Math.max(0, duration.credits - user.credits) : 0
  // 余额不足时直接在这里下单够用的最便宜积分包；没有够用的包就退回去价格页
  const coverPack = shortfall > 0 ? cheapestPackageCovering(shortfall) : undefined
  // 访客也先看到这个视频要多少积分、最便宜的够用的包多少钱
  const guestPack = !user ? cheapestPackageCovering(duration.credits) : undefined

  // 输入参数变化时刷新客户端幂等键，避免新任务误复用到旧请求
  useEffect(() => {
    clientRequestIdRef.current = null
  }, [photos[0]?.file, photos[1]?.file, styleId, duration.id])

  useEffect(() => () => {
    if (photos[0]) URL.revokeObjectURL(photos[0].previewUrl)
  }, [photos[0]])
  useEffect(() => () => {
    if (photos[1]) URL.revokeObjectURL(photos[1].previewUrl)
  }, [photos[1]])

  // 切换风格后同步时长：优先保留草稿目标和手动偏好，否则落到新风格的默认档（支持配置 defaultDurationId）
  useEffect(() => {
    if (draftTargetRef.current?.styleId === styleId) {
      const target = styleDurationList.find((d) => d.id === draftTargetRef.current!.durationId)
      draftTargetRef.current = null
      if (target) {
        setDurationId(target.id)
        return
      }
    }
    if (!styleDurationList.some((d) => d.id === durationId)) {
      const preferred = preferredDurationRef.current ? styleDurationList.find((d) => d.id === preferredDurationRef.current) : undefined
      setDurationId((preferred ?? defaultStyleDuration(currentStyle)).id)
    }
  }, [styleId])

  // 任何入口（生成器风格卡、首页 Hero 标签、样片“制作同款”）改变风格都视为用户手动选择并记录埋点；
  // 草稿恢复与余额兜底引发的程序切换跳过 userTouched 与 style_selected
  useEffect(() => {
    const isProgrammatic = suppressStyleTrackRef.current === styleId
    if (isProgrammatic) {
      suppressStyleTrackRef.current = null
    } else if (styleId !== initialStyleRef.current) {
      userTouchedRef.current = true
    }
    if (styleId !== lastTrackedStyleRef.current) {
      lastTrackedStyleRef.current = styleId
      if (!isProgrammatic) track('style_selected', { style_id: styleId })
    }
  }, [styleId])

  // P0-2 防二次催付：仅在每个登录用户首次加载且用户未显式指定/手动选择/恢复草稿时执行一次，
  // 若有部分余额（如刚买完最小积分包）却买不起当前默认档，自动切到买得起的单人最短档；
  // 之后用户点击 12s/18s 或切双人标签绝不再被弹回
  useEffect(() => {
    if (!user) {
      autoAdjustedUserRef.current = null
      return
    }
    if (autoAdjustedUserRef.current === user.id) return
    autoAdjustedUserRef.current = user.id
    if (user.credits <= 0 || shortfall <= 0) return
    if (isExplicitStyle || userTouchedRef.current || anyPhoto || draftLoadedRef.current) return
    const affordable = STYLES.find((s) => styleDurations(s).some((d) => d.credits <= user.credits))
    if (!affordable) return
    const affordableDur = styleDurations(affordable).find((d) => d.credits <= user.credits) ?? defaultStyleDuration(affordable)
    if (affordable.id !== styleId) {
      suppressStyleTrackRef.current = affordable.id
      selectStyle(affordable.id)
    }
    if (affordableDur.id !== duration.id) setDurationId(affordableDur.id)
  }, [user, shortfall, isExplicitStyle, anyPhoto, styleId, duration.id, selectStyle])

  // 挂载时（只在客户端）恢复登录或付款跳转前保存的草稿：照片（允许无图或仅第 2 张）、风格、时长、授权勾选
  useEffect(() => {
    let cancelled = false
    void loadDraft().then((draft) => {
      if (cancelled) return
      let returningFromSignIn = false
      try {
        const savedReturn = sessionStorage.getItem('auth.returningFromSignIn')
        const currentPath = `${location.pathname}${location.search}`
        if (savedReturn === currentPath) {
          returningFromSignIn = true
          sessionStorage.removeItem('auth.returningFromSignIn')
        }
      } catch {
        // 隐私模式下忽略
      }
      if (!draft || photosRef.current[0] || photosRef.current[1]) return
      const file = draft.file ? new File([draft.file], draft.name ?? 'photo', { type: draft.type ?? draft.file.type }) : null
      const file2 = draft.file2 ? new File([draft.file2], draft.name2 ?? 'photo-2', { type: draft.type2 ?? draft.file2.type }) : null
      // 显式风格入口（如分享页点“制作同款”带 ?style= 或风格落地页）：仅在“从同页登录回跳”时恢复登录前保存的草稿风格，
      // 其余情况尊重用户新点进来的显式风格；读取并移除标记放在 !cancelled 分支避免 React StrictMode 双挂载提前清空
      const keepExplicit = isExplicitStyle && !returningFromSignIn
      const nextStyle = keepExplicit ? styleId : STYLES.some((s) => s.id === draft.styleId) ? draft.styleId : styleId
      const nextStyleObj = findStyle(nextStyle) ?? featuredStyle
      const nextStyleDurations = styleDurations(nextStyleObj)
      const nextDuration = nextStyleDurations.some((d) => d.id === draft.durationId) ? draft.durationId : defaultStyleDuration(nextStyleObj).id
      draftLoadedRef.current = true
      draftRef.current = { file, file2, styleId: nextStyle, durationId: nextDuration, consent: draft.consent }
      // 若页面显式风格覆盖了旧草稿风格/时长，立即写回 IndexedDB，确保后续登录或付款回跳不会变回旧风格
      if (nextStyle !== draft.styleId || nextDuration !== draft.durationId) {
        void saveDraft({
          ...(file ? { file, name: file.name, type: file.type } : {}),
          ...(file2 ? { file2, name2: file2.name, type2: file2.type } : {}),
          styleId: nextStyle,
          durationId: nextDuration,
          consent: draft.consent,
        }).then((ok) => {
          if (!cancelled) setDraftSaved(ok)
        })
      }
      if (nextStyleDurations.length > 1) preferredDurationRef.current = nextDuration
      if (nextStyle !== styleId) draftTargetRef.current = { styleId: nextStyle, durationId: nextDuration }
      if (file || file2) {
        setPhotos([
          file ? { file, previewUrl: URL.createObjectURL(file), uploadId: null } : null,
          file2 ? { file: file2, previewUrl: URL.createObjectURL(file2), uploadId: null } : null,
        ])
      }
      if (!keepExplicit && nextStyle !== styleId) {
        suppressStyleTrackRef.current = nextStyle
        selectStyle(nextStyle)
      }
      setDurationId(nextDuration)
      setConsent(draft.consent)
      setDraftSaved(true)
      // 仅当地址栏带 #create 锚点且确实恢复了照片时滚入生成器，并尊重减弱动效设置
      if ((file || file2) && location.hash === '#create') {
        const behavior: ScrollBehavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
        requestAnimationFrame(() => rootRef.current?.scrollIntoView({ behavior, block: 'center' }))
      }
    })
    return () => {
      cancelled = true
    }
    // 只在首次挂载时读草稿
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 刷新页面后自动恢复最近一条仍在进行中的生成任务，避免用户以为任务丢了
  useEffect(() => {
    if (!user || generation) return
    let cancelled = false
    void api<{ generations: Generation[] }>('/api/generations?page=1')
      .then((data) => {
        if (cancelled) return
        const active = data.generations.find(isActiveGeneration)
        if (active) setGeneration(active)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
    // 仅在登录态变化时检查一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id])

  // 保存草稿（支持带照片，也支持任意入口选了非默认风格或非默认时长，跨登录不丢上下文）
  useEffect(() => {
    if (generation) return
    if (photo && photo.file === draftClearedRef.current) return
    const defaultDurId = defaultStyleDuration(currentStyle).id
    const hasCustomChoice = draftLoadedRef.current || anyPhoto || userTouchedRef.current || styleId !== initialStyleRef.current || duration.id !== defaultDurId || consent
    if (!hasCustomChoice) return
    const prev = draftRef.current
    const file = photos[0]?.file ?? null
    const file2 = photos[1]?.file ?? null
    if (prev && prev.file === file && prev.file2 === file2 && prev.styleId === styleId && prev.durationId === duration.id && prev.consent === consent) {
      return
    }
    draftRef.current = { file, file2, styleId, durationId: duration.id, consent }
    void saveDraft({
      ...(file ? { file, name: file.name, type: file.type } : {}),
      ...(file2 ? { file2, name2: file2.name, type2: file2.type } : {}),
      styleId,
      durationId: duration.id,
      consent,
    }).then((ok) => setDraftSaved(ok))
  }, [photos, photo, anyPhoto, styleId, duration.id, consent, generation])

  // 记录漏斗付费墙曝光（每个缺口组合去重一次）
  useEffect(() => {
    if (!user || shortfall <= 0 || !coverPack) return
    const key = `${styleId}:${duration.id}:${coverPack.id}`
    if (paywallTrackedRef.current === key) return
    paywallTrackedRef.current = key
    track('paywall_view', { style_id: styleId, duration_id: duration.id, pack_id: coverPack.id, shortfall })
  }, [user, shortfall, coverPack, styleId, duration.id])

  useEffect(() => {
    if (!generation || !isActiveGeneration(generation)) return
    const timer = setTimeout(async () => {
      try {
        const data = await api<{ generation: Generation }>(`/api/generations/${generation.id}`)
        setError(null)
        setGeneration(data.generation)
        if (!isActiveGeneration(data.generation)) await refresh()
      } catch (err) {
        setError(errorCode(err))
        setGeneration({ ...generation })
      }
    }, POLL_MS)
    return () => clearTimeout(timer)
  }, [generation, refresh])

  async function upload(file: File) {
    setUploading((n) => n + 1)
    try {
      const form = new FormData()
      form.append('file', file)
      const data = await api<{ upload: { id: string } }>('/api/uploads', { form })
      return data.upload.id
    } finally {
      setUploading((n) => n - 1)
    }
  }

  async function selectFile(file: File | undefined, slot: Slot = 0) {
    if (!file) return
    setError(null)
    setPreparingSlot(slot)
    let prepared: Awaited<ReturnType<typeof preparePhoto>>
    try {
      // 先查尺寸（太小 / 太窄太扁直接让用户换一张），再把大照片缩小（手机原图会让上传接口 CPU 超限），见 lib/prepare-photo.ts。
      // 放在格式检查前面：浏览器能解开的 HEIC 等格式缩完就是 JPEG
      prepared = await preparePhoto(file)
    } finally {
      setPreparingSlot(null)
    }
    if (prepared.problem) return setError(prepared.problem)
    file = prepared.file
    if (!(site.upload.contentTypes as readonly string[]).includes(file.type)) return setError('unsupported_file_type')
    if (file.size > site.upload.maxBytes) return setError('file_too_large')
    const next: Photo = { file, previewUrl: URL.createObjectURL(file), uploadId: null, uploadFailed: false }
    setPhotos((current) => (slot === 0 ? [next, current[1]] : [current[0], next]))
    setGeneration(null)
    track('photo_selected', { style_id: styleId, slot })
    if (!user) return
    try {
      const uploadId = await upload(file)
      setPhotos((current) => {
        const updated: Photos = [current[0], current[1]]
        if (updated[slot]?.file === file) updated[slot] = { ...updated[slot]!, uploadId, uploadFailed: false }
        return updated
      })
    } catch (err) {
      setPhotos((current) => {
        const updated: Photos = [current[0], current[1]]
        if (updated[slot]?.file === file) updated[slot] = { ...updated[slot]!, uploadFailed: true }
        return updated
      })
      setError(errorCode(err))
    }
  }

  async function generate() {
    const required = photos.slice(0, need)
    if (!photo || required.some((p) => p === null)) return setError('invalid_upload')
    setError(null)
    setSubmitting(true)
    const requestId = clientRequestIdRef.current ?? newClientRequestId()
    clientRequestIdRef.current = requestId
    try {
      // 还没上传的槽先传；uploadIds 的顺序 = 左、右
      const uploadIds: string[] = []
      for (const [index, item] of required.entries()) {
        const current = item!
        const uploadId = current.uploadId ?? (await upload(current.file))
        if (!current.uploadId) {
          setPhotos((now) => {
            const updated: Photos = [now[0], now[1]]
            if (updated[index as Slot]?.file === current.file) updated[index as Slot] = { ...current, uploadId, uploadFailed: false }
            return updated
          })
        }
        uploadIds.push(uploadId)
      }
      const data = await api<{ generation: Generation }>('/api/generations', {
        json: { uploadIds, durationId: duration.id, styleId, locale, consent, clientRequestId: requestId },
      })
      clientRequestIdRef.current = null
      track('generate_video', { style_id: styleId, duration_id: duration.id, credits: data.generation.creditsCost })
      draftClearedRef.current = photo.file
      await clearDraft()
      setGeneration(data.generation)
      await refresh()
    } catch (err) {
      setError(errorCode(err))
      await refresh()
    } finally {
      setSubmitting(false)
    }
  }

  function reset() {
    clientRequestIdRef.current = null
    setGeneration(null)
    setError(null)
  }

  function pickStyle(id: string) {
    userTouchedRef.current = true
    selectStyle(id)
  }

  function pickDuration(id: string) {
    userTouchedRef.current = true
    if (styleDurationList.length > 1) preferredDurationRef.current = id
    setDurationId(id)
  }

  const busy = preparingSlot !== null || uploading > 0 || submitting || (generation !== null && isActiveGeneration(generation))

  return (
    <section
      ref={rootRef}
      className="card space-y-5 p-5 shadow-[0_1px_0_var(--line),0_20px_40px_-24px_rgba(0,0,0,0.25)] sm:p-6"
      aria-labelledby="generator-title"
      data-testid="generator"
    >
      {/* 标题只给读屏和大纲用：页面 H1 之后接 H2，步骤标题是 H3 */}
      <h2 id="generator-title" className="sr-only">
        {g.title}
      </h2>
      {/* 1. 照片 */}
      <section className="space-y-3">
        <StepTitle n={1}>{g.stepPhoto}</StepTitle>
        {need === 2 ? (
          <div className="grid grid-cols-2 gap-3">
            <PhotoDrop
              photo={photos[0]}
              preparing={preparingSlot === 0}
              uploading={uploading > 0 && photos[0]?.uploadId === null && !photos[0]?.uploadFailed}
              busy={busy}
              testId="photo-input"
              label={g.photoLeft}
              onFile={(file) => void selectFile(file, 0)}
            />
            <PhotoDrop
              photo={photos[1]}
              preparing={preparingSlot === 1}
              uploading={uploading > 0 && photos[1]?.uploadId === null && !photos[1]?.uploadFailed}
              busy={busy}
              testId="photo-input-2"
              label={g.photoRight}
              onFile={(file) => void selectFile(file, 1)}
            />
          </div>
        ) : (
          <PhotoDrop
            photo={photo}
            preparing={preparingSlot === 0}
            uploading={uploading > 0 && !photo?.uploadFailed}
            busy={busy}
            testId="photo-input"
            onFile={(file) => void selectFile(file, 0)}
          />
        )}
        <p className="text-xs leading-5 text-muted">{need === 2 ? g.duoGuidance : g.guidance}</p>
        {/* 桌面访客的照片多半在手机上：扫码传到这里；手机本身不需要 */}
        {phoneOpen ? (
          <PhoneUploadPanel
            onPhoto={(file) => void selectFile(file, need === 2 && photos[0] && !photos[1] ? 1 : 0)}
            onClose={() => setPhoneOpen(false)}
          />
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => setPhoneOpen(true)}
            className="btn-ghost hidden px-3 py-1.5 text-xs md:inline-flex"
            data-testid="phone-upload-open"
          >
            <Smartphone className="size-4" /> <span>{g.phoneOpen}</span>
          </button>
        )}
      </section>

      {/* 2. 风格：只有一种风格时不显示；风格超过 4 个时用 3 列紧凑视觉卡片，标注照片数与起价并防移动端硬截断 */}
      {STYLES.length > 1 ? (
        <section className="space-y-2.5">
          <StepTitle n={2}>{g.stepStyle}</StepTitle>
          {DISPLAY_STYLES.length > 4 ? (
            <>
              <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label={g.stepStyle}>
                {DISPLAY_STYLES.map((style, idx) => {
                  const active = style.id === styleId
                  const copy = c.styles[style.id as keyof typeof c.styles]
                  const thumb = style.examples.aiVersions[0] ?? style.examples.original
                  const stylePhotos = stylePhotoCount(style)
                  const styleDurs = styleDurations(style)
                  const minCredits = Math.min(...styleDurs.map((d) => d.credits))
                  const minPack = cheapestPackageCovering(minCredits)
                  const minPrice = minPack ? formatPrice(minPack.priceCents, minPack.currency) : ''
                  return (
                    <button
                      key={style.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      tabIndex={active ? 0 : -1}
                      disabled={busy}
                      title={`${copy.name} · ${copy.tagline}`}
                      data-testid={`style-${style.id}`}
                      onClick={() => pickStyle(style.id)}
                      onKeyDown={(event) => {
                        const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
                        if (!step) return
                        event.preventDefault()
                        const next = DISPLAY_STYLES[(idx + step + DISPLAY_STYLES.length) % DISPLAY_STYLES.length]!
                        pickStyle(next.id)
                        ;(event.currentTarget.parentElement?.querySelector(`[data-testid="style-${next.id}"]`) as HTMLElement | null)?.focus()
                      }}
                      className={`flex flex-col items-center gap-1 rounded-xl p-1.5 text-center transition ${
                        active
                          ? 'bg-card shadow-sm ring-2 ring-(--style-ring,var(--ink))'
                          : 'bg-bg-soft text-muted ring-1 ring-line hover:text-fg'
                      }`}
                    >
                      {thumb ? (
                        <img
                          src={thumb.poster}
                          alt=""
                          loading="lazy"
                          className="aspect-[4/3] w-full rounded-lg object-cover object-[center_18%]"
                        />
                      ) : null}
                      <span className="w-full text-[11px] leading-tight font-semibold text-fg sm:text-xs">{copy.name}</span>
                      {minPrice ? <span className="w-full text-[10px] leading-tight text-muted tabular-nums">{g.styleTag(stylePhotos, minPrice, styleDurs.length > 1)}</span> : null}
                    </button>
                  )
                })}
              </div>
              <p className="text-xs leading-5 text-muted">
                <span className="font-semibold text-fg">{c.styles[currentStyle.id as keyof typeof c.styles].name}</span>
                {' · '}
                {c.styles[currentStyle.id as keyof typeof c.styles].tagline}
              </p>
            </>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label={g.stepStyle}>
              {DISPLAY_STYLES.map((style) => {
                const active = style.id === styleId
                const copy = c.styles[style.id as keyof typeof c.styles]
                const thumb = style.examples.aiVersions[0]
                return (
                  <button
                    key={style.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={busy}
                    data-testid={`style-${style.id}`}
                    onClick={() => pickStyle(style.id)}
                    className={`flex items-center gap-3 rounded-xl p-2 text-left transition ${
                      active
                        ? 'bg-card shadow-sm ring-2 ring-(--style-ring,var(--ink))'
                        : 'bg-bg-soft text-muted ring-1 ring-line hover:text-fg'
                    }`}
                  >
                    {thumb ? <img src={thumb.poster} alt="" loading="lazy" className="aspect-[3/4] w-10 shrink-0 rounded-md object-cover" /> : null}
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold text-fg">{copy.name}</span>
                      <span className="block text-xs text-muted">{copy.tagline}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </section>
      ) : null}

      {/* 时长 */}
      <section className="space-y-3">
        <StepTitle n={STYLES.length > 1 ? 3 : 2}>{g.stepLength}</StepTitle>
        <div
          className={`grid gap-1 rounded-xl bg-bg-soft p-1 ${styleDurationList.length === 1 ? 'grid-cols-1' : styleDurationList.length === 2 ? 'grid-cols-2' : 'grid-cols-3'}`}
          role="radiogroup"
          aria-label={g.stepLength}
        >
          {styleDurationList.map((d, idx) => {
            const active = d.id === duration.id
            return (
              <button
                key={d.id}
                type="button"
                role="radio"
                aria-checked={active}
                tabIndex={active ? 0 : -1}
                disabled={busy}
                data-testid={`duration-${d.id}`}
                onClick={() => pickDuration(d.id)}
                onKeyDown={(event) => {
                  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
                  if (!step || styleDurationList.length <= 1) return
                  event.preventDefault()
                  const next = styleDurationList[(idx + step + styleDurationList.length) % styleDurationList.length]!
                  pickDuration(next.id)
                  ;(event.currentTarget.parentElement?.querySelector(`[data-testid="duration-${next.id}"]`) as HTMLElement | null)?.focus()
                }}
                className={`rounded-lg px-2 py-2 text-center transition ${active ? 'bg-card shadow-sm ring-1 ring-line' : 'text-muted hover:text-fg'}`}
              >
                <span className="block text-sm font-semibold tabular-nums">
                  {`${g.seconds(d.seconds)}${'isFull' in d && d.isFull ? ` · ${g.full}` : ''}`}
                </span>
                <span className="block text-xs text-muted tabular-nums">{g.creditsLabel(d.credits)}</span>
              </button>
            )
          })}
        </div>
      </section>

      <label className="flex items-start gap-3 text-xs leading-5 text-muted">
        <input
          type="checkbox"
          checked={consent}
          onChange={(event) => setConsent(event.target.checked)}
          className="mt-0.5 size-4 shrink-0 accent-[var(--ink)]"
          data-testid="consent"
        />
        <span>{g.consent}</span>
      </label>

      {/* CTA */}
      <div className="space-y-2">
        {loading ? (
          <div className="btn-primary w-full py-3.5 opacity-60">
            <Spinner />
          </div>
        ) : !user ? (
          <a
            href={signInHref(config, redirectTarget, lp('/sign-in'))}
            onClick={() => {
              try {
                sessionStorage.setItem('auth.returningFromSignIn', `${location.pathname}${location.search}`)
              } catch {
                // 隐私模式下忽略
              }
              track('signin_click', { style_id: styleId, has_photo: anyPhoto ? 1 : 0 })
            }}
            className="btn-primary w-full py-3.5"
            data-testid="generator-sign-up"
          >
            <GoogleIcon /> <span>{g.ctaSignUp}</span>
          </a>
        ) : shortfall > 0 && coverPack ? (
          <>
            <button
              type="button"
              className="btn-primary w-full py-3.5"
              disabled={checkout.pending !== null || checkout.paused}
              onClick={() => checkout.buy(coverPack.id)}
              data-testid="generator-buy"
            >
              {checkout.paused ? (
                <span>{c.pricing.paused}</span>
              ) : checkout.pending === coverPack.id ? (
                <>
                  <Spinner /> <span>{c.pricing.buying}</span>
                </>
              ) : (
                <span>{g.ctaBuyPack(coverPack.credits, formatPrice(coverPack.priceCents, coverPack.currency))}</span>
              )}
            </button>
            <p className="text-center text-xs">
              <LocalLink to="/pricing" className="text-muted underline" data-testid="generator-see-packs">
                {g.seePacks}
              </LocalLink>
            </p>
            <ErrorText code={checkout.error} />
          </>
        ) : shortfall > 0 ? (
          <LocalLink to="/pricing" className="btn-primary w-full py-3.5" data-testid="generator-buy">
            {g.ctaBuy}
          </LocalLink>
        ) : (
          <button
            type="button"
            className="btn-primary w-full py-3.5"
            disabled={busy || !photosReady || !consent}
            onClick={generate}
            data-testid="generate"
          >
            {submitting ? <Spinner /> : null}
            <span>{g.ctaGenerate(duration.credits)}</span>
          </button>
        )}
        {!loading && !user && anyPhoto && draftSaved ? (
          <p className="text-center text-xs text-muted" data-testid="generator-draft-kept">
            {g.draftKept}
          </p>
        ) : null}
        {guestPack && !loading ? (
          <p className="text-center text-xs text-muted" data-testid="generator-guest-price">
            {g.guestPrice(duration.credits, formatPrice(guestPack.priceCents, guestPack.currency))}
          </p>
        ) : null}
        {user ? (
          <p className="text-center text-xs text-muted tabular-nums" data-testid="generator-balance">
            {`${g.balance(user.credits)}${shortfall > 0 ? ` · ${g.needMore(shortfall)}` : ''}`}
          </p>
        ) : null}
        {user && !photosReady && !generation && shortfall === 0 ? <p className="text-center text-xs text-muted">{g.needPhoto}</p> : null}
        {user && photosReady && !consent && !generation && shortfall === 0 ? <p className="text-center text-xs text-muted">{g.needConsent}</p> : null}
        <ErrorText code={error} />
      </div>

      {generation ? <GenerationResult generation={generation} onReset={reset} /> : null}
    </section>
  )
}

// 一个照片槽：隐藏的 input + 拖放/点击区。单人风格用完整版；双人风格并排两个，带左右标签（compact）
function PhotoDrop({
  photo,
  preparing,
  uploading,
  busy,
  testId,
  label,
  onFile,
}: {
  photo: Photo | null
  preparing: boolean
  uploading: boolean
  busy: boolean
  testId: string
  label?: string
  onFile: (file: File | undefined) => void
}) {
  const g = useContent().generator
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const compact = label !== undefined
  return (
    <div className={compact ? 'space-y-1.5' : undefined}>
      {label ? <p className="text-xs font-semibold">{label}</p> : null}
      {/* 键盘与读屏从下面的按钮进入，隐藏的 input 不占 Tab 位 */}
      <input
        ref={inputRef}
        type="file"
        accept={site.upload.contentTypes.join(',')}
        className="sr-only"
        tabIndex={-1}
        aria-label={label ?? g.dropTitle}
        data-testid={testId}
        onChange={(event) => {
          onFile(event.target.files?.[0])
          event.target.value = ''
        }}
      />
      <button
        type="button"
        disabled={busy}
        onClick={() => inputRef.current?.click()}
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          onFile(event.dataTransfer.files?.[0])
        }}
        className={`flex w-full items-center justify-center rounded-xl border-2 border-dashed text-center transition ${compact ? 'px-2 py-4' : 'px-4 py-6'} ${
          dragging ? 'border-accent bg-accent/5' : 'border-line hover:border-fg/40'
        }`}
      >
        {preparing ? (
          <span className="flex flex-col items-center gap-2 py-2">
            <Spinner className="size-5" />
            <span className="text-xs font-medium text-muted">{g.preparing}</span>
          </span>
        ) : photo ? (
          <span className={`flex items-center gap-4 text-left ${compact ? 'flex-col gap-2 text-center' : ''}`}>
            <img src={photo.previewUrl} alt="" className={`rounded-lg object-cover ${compact ? 'size-16' : 'size-20'}`} />
            <span className="space-y-1">
              <span className="flex items-center gap-1.5 text-sm font-semibold">
                {uploading ? (
                  <Spinner />
                ) : photo.uploadFailed ? (
                  <CircleAlert className="size-4 text-red-600 dark:text-red-400" />
                ) : (
                  <CircleCheck className="size-4 text-emerald-600" />
                )}
                <span>{uploading ? g.uploading : photo.uploadFailed ? g.uploadFailed : g.uploaded}</span>
              </span>
              <span className="block text-xs text-muted underline">{g.change}</span>
            </span>
          </span>
        ) : (
          <span className="flex flex-col items-center gap-2.5">
            <span className="grid size-11 place-items-center rounded-full bg-ink text-ink-fg">
              <Upload className="size-5" />
            </span>
            <span className="text-sm font-semibold">{g.dropTitle}</span>
            {compact ? null : <span className="text-xs text-muted">{g.dropHint}</span>}
          </span>
        )}
      </button>
    </div>
  )
}

function StepTitle({ n, children }: { n: number; children: string }) {
  return (
    <h3 className="flex items-center gap-2 text-sm font-semibold">
      <span className="grid size-5 place-items-center rounded-full bg-(--step-bg,var(--ink)) text-[11px] text-(--step-fg,var(--ink-fg))">{n}</span>
      <span>{children}</span>
    </h3>
  )
}

function GenerationResult({ generation, onReset }: { generation: Generation; onReset: () => void }) {
  const c = useContent()
  const g = c.generator
  const locale = useLocale()
  const lp = useLocalePath()
  const [sharing, setSharing] = useState(false)
  const [shareCopied, setShareCopied] = useState(false)
  const [shareError, setShareError] = useState<string | null>(null)
  const [shareId, setShareId] = useState<string | null>(generation.shareId ?? null)

  async function shareNow() {
    if (!generation.videoUrl) return
    setSharing(true)
    setShareError(null)
    try {
      let id = shareId
      if (!id) {
        const poster = await captureSharePoster(generation.videoUrl, c.common.aiGenerated)
        const res = await api<{ shareId: string }>(`/api/generations/${generation.id}/share`, {
          method: 'POST',
          blob: poster ?? undefined,
        })
        id = res.shareId
        setShareId(id)
      }
      const shareUrl = `${window.location.origin}${lp(`/v/${id}`)}`
      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        try {
          await navigator.share({ title: c.share.title, text: c.share.heading, url: shareUrl })
          return
        } catch {
          // 用户取消系统分享或不支持时回退复制链接
        }
      }
      await navigator.clipboard?.writeText(shareUrl)
      setShareCopied(true)
      setTimeout(() => setShareCopied(false), 2500)
    } catch (err) {
      setShareError(errorCode(err))
    } finally {
      setSharing(false)
    }
  }

  return (
    <div className="space-y-3 rounded-xl border border-line bg-bg-soft p-4" data-testid="generation-status" data-status={generation.status}>
      {isActiveGeneration(generation) ? (
        <div className="space-y-2 text-sm">
          <p className="flex items-start gap-2">
            <Spinner className="mt-0.5 size-4 shrink-0" />
            <span>{generation.status === 'queued' ? g.queued : g.processing}</span>
          </p>
          <LocalLink to="/dashboard" className="inline-block text-xs font-medium text-muted underline underline-offset-2">
            {g.viewAll}
          </LocalLink>
        </div>
      ) : generation.status === 'succeeded' && generation.videoUrl ? (
        <>
          <p className="flex items-center gap-2 text-sm font-semibold">
            <CircleCheck className="size-4 text-emerald-600" /> <span>{g.succeeded}</span>
          </p>
          <div className="relative mx-auto w-fit">
            <AiBadge />
            <video src={generation.videoUrl} controls playsInline className="max-h-[420px] rounded-lg bg-black" data-testid="generation-video" />
          </div>
          <p className="text-xs text-muted" data-testid="ai-notice">
            {`${g.aiNotice}${generation.expiresAt ? ` ${g.expiresOn(formatDate(generation.expiresAt, locale))}` : ''}`}
          </p>
          <div className="flex flex-wrap gap-2">
            <a href={`${generation.videoUrl}?download=1`} className="btn-primary px-4 py-2" download>
              <Download className="size-4" /> <span>{g.download}</span>
            </a>
            {site.share.enabled ? (
              <button type="button" className="btn-ghost px-4 py-2" disabled={sharing} onClick={shareNow} data-testid="generation-share">
                {sharing ? <Spinner className="size-4" /> : <Share2 className="size-4" />}
                <span>{sharing ? g.sharing : shareCopied ? g.shareCopied : g.share}</span>
              </button>
            ) : null}
            <LocalLink to="/dashboard" className="btn-ghost px-4 py-2">
              {g.viewAll}
            </LocalLink>
            <button type="button" className="btn-ghost px-4 py-2" onClick={onReset}>
              {g.makeAnother}
            </button>
          </div>
          <ErrorText code={shareError} />
        </>
      ) : (
        <div className="space-y-2 text-sm">
          <p className="flex items-center gap-2 font-semibold text-red-600 dark:text-red-400">
            <CircleAlert className="size-4" /> <span>{g.failed}</span>
          </p>
          {generation.refunded ? <p className="text-muted">{g.refunded}</p> : null}
          <button type="button" className="btn-ghost px-4 py-2" onClick={onReset}>
            {g.makeAnother}
          </button>
        </div>
      )}
    </div>
  )
}
