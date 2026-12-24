import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { ArrowRight, Camera, Check, Clock, Coins, Film, Flame, ShieldCheck, Smartphone, Sparkles, X } from 'lucide-react'
import { Faq, faqJsonLd } from '#/components/Faq'
import { Generator } from '#/components/Generator'
import { HolidaySnow } from '#/components/HolidaySnow'
import { Pricing } from '#/components/Pricing'
import { VideoCard } from '#/components/VideoCard'
import { LocalLink } from '#/components/ui'
import { DISPLAY_STYLES, STYLES, articlePath, featuredStyle, findStyle, formatPrice, site, styleLandingArticle } from '#/config/site'
import { getContent, localeFromParam, pageHead, useContent } from '#/lib/i18n'
import { homeJsonLd, jsonLdScript } from '#/lib/seo'

// ?style=<id> 预选风格（不存在的 id 忽略）
export const Route = createFileRoute('/{-$locale}/')({
  validateSearch: (search: Record<string, unknown>): { style?: string } => ({
    style: typeof search.style === 'string' && findStyle(search.style) ? search.style : undefined,
  }),
  head: ({ params }) => {
    const locale = localeFromParam(params.locale)
    const c = getContent(locale)
    const head = pageHead(locale, '/', c.meta.homeTitle, c.meta.homeDescription)
    return {
      ...head,
      scripts: [
        jsonLdScript(homeJsonLd(locale, c.meta.homeDescription, { name: `${c.hero.aiVersion} – ${site.keyword}`, description: c.madeWith.body })),
        jsonLdScript(faqJsonLd(c.faq.items)),
      ],
    }
  },
  component: Home,
})

const FEATURE_ICONS = [Camera, Film, Smartphone, Clock, ShieldCheck, Coins]

function Home() {
  const c = useContent()
  const ex = site.examples
  const search = Route.useSearch()
  // hero 标签和生成器共用同一个风格；SSR 默认显示主推风格（或 URL 指定的）
  const [styleId, setStyleId] = useState<string>(search.style ?? featuredStyle.id)
  const style = findStyle(styleId) ?? featuredStyle
  const styleCopy = (id: string) => c.styles[id as keyof typeof c.styles]
  const formatCredit = (credit?: string) => {
    if (!credit) return credit
    if (credit === 'AI demo · fictional person') return c.common.aiDemoCredit
    if (credit === 'AI demo · fictional people') return c.common.aiDemoCreditPlural
    return credit
  }
  const jumpToStyle = (id: string) => {
    setStyleId(id)
    const behavior: ScrollBehavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    document.getElementById('create')?.scrollIntoView({ behavior, block: 'start' })
  }
  return (
    <>
      {/* Hero：桌面端左生成器 + 右吸顶成品对比；移动端通过 Grid 行列定位让成品对比紧跟标题露出首屏，再进入生成器 */}
      <section className="relative overflow-x-clip">
        <div className="hero-glow pointer-events-none absolute inset-0" aria-hidden />
        <HolidaySnow />
        <div className="container-page relative grid items-start gap-8 py-8 lg:grid-cols-[minmax(0,440px)_1fr] lg:gap-x-14 lg:gap-y-5 lg:py-12">
          <div className="min-w-0 space-y-4 lg:col-start-1 lg:row-start-1">
            <h1 className="font-display text-4xl leading-[1.06] tracking-tight sm:text-5xl lg:text-6xl">{c.hero.title}</h1>
            <p className="text-base leading-7 text-muted sm:text-lg sm:leading-8">{c.hero.subtitle}</p>
          </div>
          <div className="flex min-w-0 flex-col gap-4 lg:col-start-2 lg:row-start-1 lg:row-span-2 lg:sticky lg:top-24 lg:gap-5">
            <span className="chip w-fit">
              <Flame className="size-4 text-accent" /> {c.hero.badge}
            </span>
            {STYLES.length > 1 ? (
              <div role="tablist" aria-label={c.generator.stepStyle} className="flex flex-nowrap gap-2 overflow-x-auto pb-1 lg:flex-wrap lg:overflow-visible lg:pb-0">
                {DISPLAY_STYLES.map((s) => {
                  const active = s.id === style.id
                  return (
                    <button
                      key={s.id}
                      type="button"
                      role="tab"
                      id={`hero-tab-${s.id}`}
                      aria-selected={active}
                      aria-controls="hero-panel"
                      tabIndex={active ? 0 : -1}
                      data-testid={`hero-tab-${s.id}`}
                      onClick={() => setStyleId(s.id)}
                      onKeyDown={(event) => {
                        // 左右方向键在标签间移动并选中
                        const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
                        if (!step) return
                        event.preventDefault()
                        const next = DISPLAY_STYLES[(DISPLAY_STYLES.indexOf(s) + step + DISPLAY_STYLES.length) % DISPLAY_STYLES.length]!
                        setStyleId(next.id)
                        document.getElementById(`hero-tab-${next.id}`)?.focus()
                      }}
                      className={`shrink-0 whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold transition ${
                        active
                          ? 'bg-(--tab-active-bg,var(--ink)) text-(--tab-active-fg,var(--ink-fg)) shadow-sm'
                          : 'bg-bg-soft text-muted ring-1 ring-line hover:text-fg'
                      }`}
                    >
                      {styleCopy(s.id).name}
                    </button>
                  )
                })}
              </div>
            ) : null}
            <div
              // 原片 + 样片一共 2 段时用宽双列居中，兼顾画面饱满与三列一致的视觉权重
              className={`grid gap-3 sm:gap-4 ${style.examples.aiVersions.length === 1 ? 'mx-auto w-full max-w-[500px] grid-cols-2' : 'grid-cols-3'}`}
              {...(STYLES.length > 1 ? { id: 'hero-panel', role: 'tabpanel', 'aria-labelledby': `hero-tab-${style.id}` } : {})}
            >
              <VideoCard
                key={`${style.id}-original`}
                eager
                video={style.examples.original.video}
                poster={style.examples.original.poster}
                label={c.hero.original}
                credit={formatCredit(style.examples.original.credit)}
              />
              {style.examples.aiVersions.map((v) => (
                <VideoCard
                  key={v.video}
                  eager
                  video={v.video}
                  poster={v.poster}
                  credit={formatCredit(v.credit)}
                  label={
                    <>
                      <Sparkles className="size-3" /> {c.hero.aiVersion}
                    </>
                  }
                />
              ))}
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {c.hero.chips.map((chip) => (
                <span key={chip} className="chip">
                  {chip}
                </span>
              ))}
            </div>
            <p className="text-center text-xs text-muted">{c.hero.creditNote}</p>
            <div className="flex flex-wrap justify-center gap-x-8 gap-y-2 text-sm font-medium">
              <LocalLink to={articlePath('trend')} className="inline-flex items-center gap-1.5 hover:text-accent-text">
                {c.articles.trend.title} <ArrowRight className="size-4" />
              </LocalLink>
              <LocalLink to={articlePath('howTo')} className="inline-flex items-center gap-1.5 hover:text-accent-text">
                {c.articles.howTo.title} <ArrowRight className="size-4" />
              </LocalLink>
            </div>
          </div>
          <div className="min-w-0 scroll-mt-20 lg:col-start-1 lg:row-start-2" id="create">
            <Generator styleId={style.id} onStyleChange={setStyleId} explicitStyle={Boolean(search.style)} />
          </div>
        </div>
      </section>

      {/* Problem：不用本站时的麻烦，文案设为 null 就不渲染 */}
      {c.problem ? (
        <section id="problem" className="scroll-mt-20 border-t border-line py-20">
          <div className="container-page">
            <p className="eyebrow text-accent-text">{c.problem.eyebrow}</p>
            <h2 className="mt-3 max-w-2xl font-display text-4xl leading-tight sm:text-5xl">{c.problem.title}</h2>
            <div className="mt-12 grid gap-5 md:grid-cols-3">
              {c.problem.items.map((item) => (
                <div key={item.title} className="card p-6">
                  <h3 className="text-lg font-semibold">{item.title}</h3>
                  <p className="mt-2 leading-7 text-muted">{item.body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>
      ) : null}

      {/* With / Without：自己做和用本站逐行对比，文案设为 null 就不渲染 */}
      {c.withWithout ? (
        <section id="compare" className="scroll-mt-20 border-t border-line bg-bg-soft/60 py-20">
          <div className="container-page max-w-4xl">
            <p className="eyebrow text-accent-text">{c.withWithout.eyebrow}</p>
            <h2 className="mt-3 font-display text-4xl leading-tight sm:text-5xl">{c.withWithout.title}</h2>
            <table className="mt-10 w-full table-fixed overflow-hidden rounded-2xl bg-card text-left ring-1 ring-line">
              <thead>
                <tr className="border-b border-line text-sm">
                  <th scope="col" className="p-4 font-semibold text-muted">
                    {c.withWithout.without}
                  </th>
                  <th scope="col" className="p-4 font-semibold">
                    {c.withWithout.with}
                  </th>
                </tr>
              </thead>
              <tbody>
                {c.withWithout.rows.map((row) => (
                  <tr key={row.with} className="border-b border-line last:border-0">
                    <td className="p-4 align-top text-muted">
                      <span className="flex items-start gap-2">
                        <X className="mt-1 size-4 shrink-0 text-rose-500" aria-hidden /> {row.without}
                      </span>
                    </td>
                    <td className="p-4 align-top">
                      <span className="flex items-start gap-2">
                        <Check className="mt-1 size-4 shrink-0 text-emerald-600" aria-hidden /> {row.with}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {/* How to：三步流程（关键词 H2；HowTo 富结果已下线，只用语义化有序列表） */}
      <section id="how-it-works" className="scroll-mt-20 border-t border-line py-20">
        <div className="container-page">
          <p className="eyebrow text-accent-text">{c.howTo.eyebrow}</p>
          <h2 className="mt-3 max-w-2xl font-display text-4xl leading-tight sm:text-5xl">{c.howTo.title}</h2>
          <ol className="mt-12 grid gap-5 md:grid-cols-3">
            {c.howTo.steps.map((step, index) => (
              <li key={step.title} className="card p-6">
                <span className="font-display text-4xl text-accent">{index + 1}</span>
                <h3 className="mt-3 text-lg font-semibold">{step.title}</h3>
                <p className="mt-2 leading-7 text-muted">{step.body}</p>
              </li>
            ))}
          </ol>
          <div className="mt-8 flex flex-wrap items-center gap-x-8 gap-y-3 text-sm font-semibold">
            <a href="#create" className="btn-primary">
              {c.howTo.cta}
            </a>
            <LocalLink to={articlePath('howTo')} className="inline-flex items-center gap-1.5 hover:text-accent-text">
              {c.howTo.guide} <ArrowRight className="size-4" />
            </LocalLink>
          </div>
        </div>
      </section>

      {/* Made with：照片 → 成片；1-2 种风格沿用双列，3 种及以上顶部主打+下方双列画廊，消除左侧大片空白 */}
      <section id="examples" className="scroll-mt-20 border-t border-line bg-bg-soft/60 py-20">
        {DISPLAY_STYLES.length <= 2 ? (
          <div className="container-page grid items-center gap-12 lg:grid-cols-[1fr_1.1fr]">
            <div className="space-y-4">
              <p className="eyebrow text-accent-text">{c.madeWith.eyebrow}</p>
              <h2 className="font-display text-4xl leading-tight sm:text-5xl">{c.madeWith.title}</h2>
              <p className="max-w-md text-lg leading-8 text-muted">{c.madeWith.body}</p>
            </div>
            {/* 每种风格各一行（服务端渲染，不依赖 JS）；单风格且没有落地页时不显示风格名 */}
            <div className="space-y-10">
              {DISPLAY_STYLES.map((s) => (
                <div key={s.id} className="space-y-3" data-testid={`made-with-${s.id}`}>
                  {STYLES.length > 1 || styleLandingArticle(s.id) ? (
                    <p className="text-sm">
                      {styleLandingArticle(s.id) ? (
                        <LocalLink to={`/${styleLandingArticle(s.id)!.slug}`} className="font-semibold hover:text-accent-text" data-testid={`made-with-link-${s.id}`}>
                          {styleCopy(s.id).name}
                        </LocalLink>
                      ) : (
                        <span className="font-semibold">{styleCopy(s.id).name}</span>
                      )}
                      <span className="text-muted"> · {styleCopy(s.id).tagline}</span>
                    </p>
                  ) : null}
                  <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-4">
                    <figure>
                      <img src={s.examples.madeWith.photo} alt={c.alt.inputPhoto} loading="lazy" className="aspect-[3/4] w-full rounded-2xl object-cover ring-1 ring-line" />
                      <figcaption className="mt-2 text-center text-xs text-muted">{c.madeWith.photoLabel}</figcaption>
                    </figure>
                    <ArrowRight className="size-6 text-muted" aria-hidden />
                    <div>
                      <VideoCard video={s.examples.madeWith.video} poster={s.examples.madeWith.poster} />
                      <p className="mt-2 text-center text-xs text-muted">{c.madeWith.resultLabel}</p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="container-page space-y-10">
            <div className="grid items-center gap-10 lg:grid-cols-[1fr_1.15fr]">
              <div className="space-y-4">
                <p className="eyebrow text-accent-text">{c.madeWith.eyebrow}</p>
                <h2 className="font-display text-4xl leading-tight sm:text-5xl">{c.madeWith.title}</h2>
                <p className="max-w-md text-lg leading-8 text-muted">{c.madeWith.body}</p>
                <div className="pt-2">
                  <a href="#create" className="btn-primary">
                    {c.howTo.cta}
                  </a>
                </div>
              </div>
              {(() => {
                const s = DISPLAY_STYLES[0]!
                return (
                  <div key={s.id} className="card space-y-3 p-5" data-testid={`made-with-${s.id}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <p>
                        {styleLandingArticle(s.id) ? (
                          <LocalLink to={`/${styleLandingArticle(s.id)!.slug}`} className="font-semibold hover:text-accent-text" data-testid={`made-with-link-${s.id}`}>
                            {styleCopy(s.id).name}
                          </LocalLink>
                        ) : (
                          <span className="font-semibold">{styleCopy(s.id).name}</span>
                        )}
                        <span className="text-muted"> · {styleCopy(s.id).tagline}</span>
                      </p>
                      <button type="button" onClick={() => jumpToStyle(s.id)} className="text-xs font-semibold text-accent-text hover:underline">
                        {c.madeWith.tryStyle} →
                      </button>
                    </div>
                    <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-4">
                      <figure>
                        <img src={s.examples.madeWith.photo} alt={c.alt.inputPhoto} loading="lazy" className="aspect-[3/4] w-full rounded-2xl object-cover ring-1 ring-line" />
                        <figcaption className="mt-2 text-center text-xs text-muted">{c.madeWith.photoLabel}</figcaption>
                      </figure>
                      <ArrowRight className="size-5 text-muted" aria-hidden />
                      <div>
                        <VideoCard video={s.examples.madeWith.video} poster={s.examples.madeWith.poster} />
                        <p className="mt-2 text-center text-xs text-muted">{c.madeWith.resultLabel}</p>
                      </div>
                    </div>
                  </div>
                )
              })()}
            </div>
            <div className="grid gap-6 md:grid-cols-2">
              {DISPLAY_STYLES.slice(1).map((s) => (
                <div key={s.id} className="card space-y-3 p-5" data-testid={`made-with-${s.id}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                    <p>
                      {styleLandingArticle(s.id) ? (
                        <LocalLink to={`/${styleLandingArticle(s.id)!.slug}`} className="font-semibold hover:text-accent-text" data-testid={`made-with-link-${s.id}`}>
                          {styleCopy(s.id).name}
                        </LocalLink>
                      ) : (
                        <span className="font-semibold">{styleCopy(s.id).name}</span>
                      )}
                      <span className="text-muted"> · {styleCopy(s.id).tagline}</span>
                    </p>
                    <button type="button" onClick={() => jumpToStyle(s.id)} className="text-xs font-semibold text-accent-text hover:underline">
                      {c.madeWith.tryStyle} →
                    </button>
                  </div>
                  <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 sm:gap-4">
                    <figure>
                      <img src={s.examples.madeWith.photo} alt={c.alt.inputPhoto} loading="lazy" className="aspect-[3/4] w-full rounded-2xl object-cover ring-1 ring-line" />
                      <figcaption className="mt-2 text-center text-xs text-muted">{c.madeWith.photoLabel}</figcaption>
                    </figure>
                    <ArrowRight className="size-5 text-muted" aria-hidden />
                    <div>
                      <VideoCard video={s.examples.madeWith.video} poster={s.examples.madeWith.poster} />
                      <p className="mt-2 text-center text-xs text-muted">{c.madeWith.resultLabel}</p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* What is：解释趋势本身，承接 "what is {keyword}" 信息型搜索 */}
      <section id="about" className="scroll-mt-20 py-20">
        <div className="container-page max-w-3xl">
          <p className="eyebrow text-accent-text">{c.whatIs.eyebrow}</p>
          <h2 className="mt-3 font-display text-4xl leading-tight sm:text-5xl">{c.whatIs.title}</h2>
          {c.whatIs.paragraphs.map((paragraph) => (
            <p key={paragraph} className="mt-5 text-lg leading-8 text-muted">
              {paragraph}
            </p>
          ))}
          <LocalLink to={articlePath('trend')} className="mt-6 inline-flex items-center gap-1.5 text-sm font-semibold hover:text-accent-text">
            {c.whatIs.guide} <ArrowRight className="size-4" />
          </LocalLink>
        </div>
      </section>

      {/* Specs：一行一个事实，方便搜索和 AI 直接引用 */}
      {c.specs ? (
        <section id="specs" className="scroll-mt-20 border-t border-line py-20">
          <div className="container-page max-w-3xl">
            <p className="eyebrow text-accent-text">{c.specs.eyebrow}</p>
            <h2 className="mt-3 font-display text-4xl leading-tight sm:text-5xl">{c.specs.title}</h2>
            <dl className="mt-10 divide-y divide-line border-y border-line">
              {c.specs.rows.map((row) => (
                <div key={row.label} className="grid gap-1 py-4 sm:grid-cols-[12rem_1fr] sm:gap-6">
                  <dt className="font-semibold">{row.label}</dt>
                  <dd className="text-muted">{row.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>
      ) : null}

      {/* Features */}
      <section id="features" className="scroll-mt-20 border-t border-line py-20">
        <div className="container-page">
          <p className="eyebrow text-accent-text">{c.features.eyebrow}</p>
          <h2 className="mt-3 max-w-2xl font-display text-4xl leading-tight sm:text-5xl">{c.features.title}</h2>
          <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {c.features.items.map((item, index) => {
              const Icon = FEATURE_ICONS[index % FEATURE_ICONS.length]!
              return (
                <div key={item.title} className="card p-6">
                  <span className="grid size-10 place-items-center rounded-xl bg-bg-soft">
                    <Icon className="size-5" />
                  </span>
                  <h3 className="mt-5 text-lg font-semibold">{item.title}</h3>
                  <p className="mt-2 leading-7 text-muted">{item.body}</p>
                </div>
              )
            })}
          </div>
        </div>
      </section>

      {/* Ideas：左右交替 */}
      <section className="border-t border-line py-20">
        <div className="container-page">
          <p className="eyebrow text-accent-text">{c.ideas.eyebrow}</p>
          <h2 className="mt-3 font-display text-4xl leading-tight sm:text-5xl">{c.ideas.title}</h2>
          <div className="mt-14 space-y-20">
            {c.ideas.items.map((idea, index) => {
              const media = ex.ideas[index % ex.ideas.length]!
              const flip = index % 2 === 1
              return (
                <div key={idea.title} className="grid items-center gap-10 md:grid-cols-2">
                  <div className={`grid grid-cols-[0.8fr_1fr] items-end gap-4 ${flip ? 'md:order-2' : ''}`}>
                    <img src={media.photo} alt={c.alt.inputPhoto} loading="lazy" className="aspect-[3/4] w-full rounded-2xl object-cover ring-1 ring-line" />
                    <VideoCard video={media.video} poster={media.poster} />
                  </div>
                  <div className="space-y-4">
                    <span className="font-display text-5xl text-accent">0{index + 1}</span>
                    <h3 className="font-display text-3xl">{idea.title}</h3>
                    <p className="max-w-md text-lg leading-8 text-muted">{idea.body}</p>
                    <a href="#create" className="inline-flex items-center gap-1.5 text-sm font-semibold hover:text-accent-text">
                      {c.ideas.cta} <ArrowRight className="size-4" />
                    </a>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </section>

      {/* Pricing */}
      <section id="pricing" className="scroll-mt-20 border-t border-line bg-bg-soft/60 py-20">
        <div className="container-page">
          <div className="mx-auto mb-12 max-w-2xl text-center">
            <p className="eyebrow text-accent-text">{c.pricing.eyebrow}</p>
            <h2 className="mt-3 font-display text-4xl sm:text-5xl">{c.pricing.title}</h2>
            <p className="mt-4 text-muted">{c.pricing.subtitle}</p>
          </div>
          <Pricing />
        </div>
      </section>

      {/* FAQ */}
      <section id="faq" className="scroll-mt-20 py-20">
        <div className="container-page">
          <Faq />
        </div>
      </section>

      {/* Final CTA */}
      <section className="pb-24">
        <div className="container-page">
          <div className="holiday-cta relative overflow-hidden rounded-3xl bg-ink px-6 py-16 text-center text-ink-fg sm:px-12">
            <div
              className="pointer-events-none absolute inset-0 opacity-40 [background:radial-gradient(50%_60%_at_20%_0%,var(--accent),transparent_70%),radial-gradient(40%_50%_at_90%_100%,var(--accent-2),transparent_70%)]"
              aria-hidden
            />
            <div className="relative space-y-5">
              <h2 className="font-display text-4xl leading-tight sm:text-5xl">{c.finalCta.title}</h2>
              <p className="mx-auto max-w-xl opacity-80">{c.finalCta.body}</p>
              <a href="#create" className="btn mt-2 bg-ink-fg text-ink hover:opacity-90">
                {c.finalCta.cta} · {formatPrice(site.packages[0]!.priceCents, site.packages[0]!.currency)}+
              </a>
            </div>
          </div>
        </div>
      </section>
    </>
  )
}
