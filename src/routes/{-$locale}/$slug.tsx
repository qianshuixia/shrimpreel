import { createFileRoute, notFound } from '@tanstack/react-router'
import { useState } from 'react'
import { Sparkles } from 'lucide-react'
import { ArticleCards } from '#/components/ArticleCards'
import { faqJsonLd, FaqList } from '#/components/Faq'
import { Generator } from '#/components/Generator'
import { HolidaySnow } from '#/components/HolidaySnow'
import { Breadcrumbs, formatDay, LocalLink } from '#/components/ui'
import { VideoCard } from '#/components/VideoCard'
import type { Article } from '#/config/site'
import { DISPLAY_STYLES, STYLES, findArticle, findStyle, relatedArticles, site, styleLandingArticle } from '#/config/site'
import type { ArticleContent } from '#/content/en'
import { absoluteUrl, getContent, localeFromParam, pageHead, useContent, useLocale, useLocalePath } from '#/lib/i18n'
import { articleJsonLd, breadcrumbJsonLd, jsonLdScript } from '#/lib/seo'

// SEO 文章：slug 来自 site.articles。非文章 slug 不参与匹配，这样 /zh 会落到中文首页而不是被当成 slug
export const Route = createFileRoute('/{-$locale}/$slug')({
  params: {
    parse: (raw) => (findArticle(raw.slug) ? raw : false),
  },
  loader: ({ params }) => {
    const article = findArticle(params.slug)
    if (!article) throw notFound()
    return { article }
  },
  head: ({ params, loaderData }) => {
    if (!loaderData) return {}
    const { article } = loaderData
    const locale = localeFromParam(params.locale)
    const c = getContent(locale)
    const text: ArticleContent = c.articles[article.key]
    const path = `/${article.slug}`
    const head = pageHead(locale, path, `${text.title} | ${site.brandName}`, text.description)
    return {
      ...head,
      meta: [
        ...head.meta,
        { property: 'og:type', content: 'article' },
        { property: 'article:published_time', content: article.publishedAt },
        { property: 'article:modified_time', content: article.updatedAt },
        // 覆盖根路由的 og:image（同名 meta 去重后留下这里的）；宽高跟着重写，保证排在 og:image 后面。封面固定 1200×630
        ...(article.cover
          ? [
              { property: 'og:image', content: absoluteUrl(article.cover) },
              { property: 'og:image:width', content: String(site.seo.ogImageSize.width) },
              { property: 'og:image:height', content: String(site.seo.ogImageSize.height) },
              { name: 'twitter:image', content: absoluteUrl(article.cover) },
            ]
          : []),
      ],
      scripts: [
        jsonLdScript(articleJsonLd(locale, path, text, article)),
        jsonLdScript(breadcrumbJsonLd(locale, c.meta.breadcrumbHome, breadcrumbItems(c, text.title, path, isLanding(article)))),
        ...(text.faq?.length ? [jsonLdScript(faqJsonLd(text.faq))] : []),
      ],
    }
  },
  component: ArticleRoute,
})

// 落地页：landing 开着且 style 有效；style 无效时按普通文章渲染
function isLanding(article: Article) {
  return !!article.landing && !!article.style && !!findStyle(article.style)
}

// 落地页的面包屑只有“首页 → 本页”，普通文章多一级 Guides
function breadcrumbItems(c: ReturnType<typeof getContent>, title: string, path: string, landing: boolean) {
  return [...(landing ? [] : [{ name: c.guides.title, path: '/guides' }]), { name: title, path }]
}

function ArticleRoute() {
  const { article } = Route.useLoaderData()
  // key 按文章区分：站内从一个落地页跳到另一个时组件会被复用，不重建的话预选风格和生成器状态会沿用上一页
  return isLanding(article) ? <StyleLandingPage key={article.slug} article={article} /> : <ArticlePage article={article} />
}

// 正文 sections（prose + 表格），普通文章和落地页共用
function ArticleBody({ text }: { text: ArticleContent }) {
  return (
    <div className="prose-article mt-6">
      {text.sections.map((section) => (
        <section key={section.h}>
          <h2>{section.h}</h2>
          {section.p.map((paragraph) => (
            <p key={paragraph}>{paragraph}</p>
          ))}
          {section.table ? (
            <div className="my-6 overflow-x-auto">
              <table>
                <thead>
                  <tr>
                    {section.table.head.map((cell) => (
                      <th key={cell} scope="col">
                        {cell}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {section.table.rows.map((row) => (
                    <tr key={row[0]}>
                      {row.map((cell, i) =>
                        i === 0 ? (
                          <th key={i} scope="row">
                            {cell}
                          </th>
                        ) : (
                          <td key={i}>{cell}</td>
                        ),
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      ))}
    </div>
  )
}

function ArticlePage({ article }: { article: Article }) {
  const c = useContent()
  const locale = useLocale()
  const lp = useLocalePath()
  const text: ArticleContent = c.articles[article.key]
  // style 填了不存在的 id 就当没填
  const style = article.style ? findStyle(article.style) : undefined
  const related = relatedArticles(article)
  return (
    <article className="container-page max-w-3xl py-16">
      <Breadcrumbs items={breadcrumbItems(c, text.title, `/${article.slug}`, false)} />
      <h1 className="font-display text-5xl leading-tight">{text.title}</h1>
      <p className="mt-4 text-sm text-muted">
        {c.common.lastUpdated}: <time dateTime={article.updatedAt}>{formatDay(article.updatedAt, locale)}</time>
      </p>
      {article.cover ? (
        <img
          src={article.cover}
          alt={text.title}
          width={1200}
          height={630}
          fetchPriority="high"
          className="mt-8 aspect-[1200/630] w-full rounded-2xl border border-line object-cover"
        />
      ) : null}
      <p className="mt-6 text-xl leading-9 text-muted">{text.intro}</p>
      {style ? (
        <section className="mt-8" aria-labelledby="style-demo" data-testid="article-style-demo">
          <h2 id="style-demo" className="mb-4 font-display text-2xl">
            {c.guides.styleDemo}
          </h2>
          <div className={`mx-auto grid gap-3 sm:gap-4 ${style.examples.aiVersions.length === 1 ? 'max-w-[18.67rem] grid-cols-2' : 'max-w-md grid-cols-3'}`}>
            <VideoCard eager video={style.examples.original.video} poster={style.examples.original.poster} label={c.hero.original} credit={style.examples.original.credit} />
            {style.examples.aiVersions.map((v) => (
              <VideoCard
                key={v.video}
                eager
                video={v.video}
                poster={v.poster}
                credit={v.credit}
                label={
                  <>
                    <Sparkles className="size-3" /> {c.hero.aiVersion}
                  </>
                }
              />
            ))}
          </div>
        </section>
      ) : null}
      <ArticleBody text={text} />
      {text.faq?.length ? (
        <section className="mt-12" aria-labelledby="article-faq" data-testid="article-faq">
          <h2 id="article-faq" className="mb-4 font-display text-3xl">
            {c.guides.faqTitle}
          </h2>
          <FaqList items={text.faq} />
        </section>
      ) : null}
      <div className="card mt-12 flex flex-col items-start gap-4 p-6 sm:flex-row sm:items-center sm:justify-between">
        <p className="font-display text-2xl">{c.finalCta.title}</p>
        <a href={`${lp('/')}${style ? `?style=${style.id}` : ''}#create`} className="btn-primary shrink-0">
          {c.finalCta.cta}
        </a>
      </div>
      {related.length ? (
        <aside className="mt-14" aria-labelledby="related-guides">
          <h2 id="related-guides" className="mb-5 font-display text-2xl">
            {c.guides.related}
          </h2>
          <ArticleCards articles={related} headingLevel={3} />
        </aside>
      ) : null}
    </article>
  )
}

// 风格落地页：顶部嵌入预选该风格的生成器和样片，下面是正文、三步流程、FAQ、其他风格入口。
// 封面（cover）只用于分享图、Article.image 和列表卡片，落地页首屏是生成器，不显示封面
function StyleLandingPage({ article }: { article: Article }) {
  const c = useContent()
  const locale = useLocale()
  const lp = useLocalePath()
  const text: ArticleContent = c.articles[article.key]
  const pageStyle = findStyle(article.style!)!
  const [styleId, setStyleId] = useState<string>(pageStyle.id)
  const style = findStyle(styleId) ?? pageStyle
  const styleCopy = (id: string) => c.styles[id as keyof typeof c.styles]
  const related = relatedArticles(article)
  const otherStyles = DISPLAY_STYLES.filter((s) => s.id !== pageStyle.id)
  // 首页的三步写的是通用流程（单人照、按秒计费），文章可以换成本风格的
  const steps = text.steps ?? c.howTo.steps
  return (
    <article>
      <section className="relative overflow-x-clip">
        <div className="hero-glow pointer-events-none absolute inset-0" aria-hidden />
        <HolidaySnow />
        <div className="container-page relative grid items-start gap-10 py-10 lg:grid-cols-[minmax(0,440px)_1fr] lg:gap-14 lg:py-12">
          <div className="space-y-5" id="create">
            <Breadcrumbs items={breadcrumbItems(c, text.title, `/${article.slug}`, true)} />
            <h1 className="font-display text-5xl leading-[1.04] tracking-tight sm:text-6xl">{text.title}</h1>
            <p className="text-sm text-muted">
              {c.common.lastUpdated}: <time dateTime={article.updatedAt}>{formatDay(article.updatedAt, locale)}</time>
            </p>
            <p className="text-lg leading-8 text-muted">{text.intro}</p>
            <Generator styleId={style.id} onStyleChange={setStyleId} explicitStyle />
          </div>
          <div className="flex flex-col gap-5 lg:sticky lg:top-24">
            <div
              data-testid="landing-samples"
              // 原片 + 样片一共 2 段时用宽双列居中，消除右侧空白
              className={`grid gap-3 sm:gap-4 ${style.examples.aiVersions.length === 1 ? 'mx-auto w-full max-w-[500px] grid-cols-2' : 'grid-cols-3'}`}
            >
              <VideoCard
                key={`${style.id}-original`}
                eager
                video={style.examples.original.video}
                poster={style.examples.original.poster}
                label={c.hero.original}
                credit={style.examples.original.credit}
              />
              {style.examples.aiVersions.map((v) => (
                <VideoCard
                  key={v.video}
                  eager
                  video={v.video}
                  poster={v.poster}
                  credit={v.credit}
                  label={
                    <>
                      <Sparkles className="size-3" /> {c.hero.aiVersion}
                    </>
                  }
                />
              ))}
            </div>
            <p className="text-center text-xs text-muted">{c.hero.creditNote}</p>
          </div>
        </div>
      </section>
      <div className="container-page max-w-3xl pb-16">
        <ArticleBody text={text} />
        <section className="mt-12" aria-labelledby="landing-how-to">
          <p className="eyebrow text-accent-text">{c.howTo.eyebrow}</p>
          <h2 id="landing-how-to" className="mt-3 font-display text-3xl leading-tight">
            {c.howTo.title}
          </h2>
          <ol className="mt-8 grid gap-5 md:grid-cols-3">
            {steps.map((step, index) => (
              <li key={step.title} className="card p-6">
                <span className="font-display text-4xl text-accent">{index + 1}</span>
                <h3 className="mt-3 text-lg font-semibold">{step.title}</h3>
                <p className="mt-2 leading-7 text-muted">{step.body}</p>
              </li>
            ))}
          </ol>
          <div className="mt-8">
            <a href="#create" className="btn-primary">
              {c.howTo.cta}
            </a>
          </div>
        </section>
        {text.faq?.length ? (
          <section className="mt-12" aria-labelledby="article-faq" data-testid="article-faq">
            <h2 id="article-faq" className="mb-4 font-display text-3xl">
              {c.guides.faqTitle}
            </h2>
            <FaqList items={text.faq} />
          </section>
        ) : null}
        {STYLES.length > 1 ? (
          <section className="mt-12" aria-labelledby="landing-other-styles" data-testid="landing-other-styles">
            <h2 id="landing-other-styles" className="mb-5 font-display text-2xl">
              {c.guides.otherStyles}
            </h2>
            <ul className="grid gap-4 sm:grid-cols-2">
              {otherStyles.map((s) => {
                const target = styleLandingArticle(s.id)
                const copy = styleCopy(s.id)
                const inner = (
                  <>
                    <img
                      src={s.examples.aiVersions[0]?.poster ?? s.examples.original.poster}
                      alt=""
                      loading="lazy"
                      className="aspect-[9/16] w-20 shrink-0 rounded-xl object-cover ring-1 ring-line"
                    />
                    <span>
                      <span className="block font-semibold">{copy.name}</span>
                      <span className="mt-1 block text-sm text-muted">{copy.tagline}</span>
                    </span>
                  </>
                )
                const cls = 'card flex items-center gap-4 p-4 hover:text-accent-text'
                return (
                  <li key={s.id}>
                    {target ? (
                      <LocalLink to={`/${target.slug}`} className={cls} data-testid={`landing-style-${s.id}`}>
                        {inner}
                      </LocalLink>
                    ) : (
                      <a href={`${lp('/')}?style=${s.id}#create`} className={cls} data-testid={`landing-style-${s.id}`}>
                        {inner}
                      </a>
                    )}
                  </li>
                )
              })}
            </ul>
          </section>
        ) : null}
        <div className="card mt-12 flex flex-col items-start gap-4 p-6 sm:flex-row sm:items-center sm:justify-between">
          <p className="font-display text-2xl">{c.finalCta.title}</p>
          <a href="#create" className="btn-primary shrink-0">
            {c.finalCta.cta}
          </a>
        </div>
        {related.length ? (
          <aside className="mt-14" aria-labelledby="related-guides">
            <h2 id="related-guides" className="mb-5 font-display text-2xl">
              {c.guides.related}
            </h2>
            <ArticleCards articles={related} headingLevel={3} />
          </aside>
        ) : null}
      </div>
    </article>
  )
}
