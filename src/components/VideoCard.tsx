import { Pause, Play } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useContent } from '#/lib/i18n'

// 竖屏示例视频：
// - eager=true（首屏 Hero）：立即挂载 <video preload="metadata"> 并随视口自动静音播放；
// - eager=false（折叠下方画廊）：先渲染 loading="lazy" 的 <img> 封面占位，接近视口再挂载 <video>，避免 15 个视频 poster 同时抢首屏带宽；
// - prefers-reduced-motion: reduce 下不自动播放，提供 44×44px 点击播放/暂停开关，保证无障碍可播
export function VideoCard({
  video,
  poster,
  label,
  credit,
  eager = false,
  className = '',
}: {
  video: string
  poster: string
  label?: ReactNode
  credit?: string
  eager?: boolean
  className?: string
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const common = useContent().common
  const [mounted, setMounted] = useState(eager)
  const [reducedMotion, setReducedMotion] = useState(false)
  const [playing, setPlaying] = useState(false)

  useEffect(() => {
    setReducedMotion(matchMedia('(prefers-reduced-motion: reduce)').matches)
  }, [])

  // 折叠下方视频：滚入 250px 缓冲区才挂载 <video>，彻底避免首屏并发下载十几个 poster 与 metadata
  useEffect(() => {
    if (mounted) return
    const el = containerRef.current
    if (!el || typeof IntersectionObserver === 'undefined') {
      setMounted(true)
      return
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setMounted(true)
          io.disconnect()
        }
      },
      { rootMargin: '250px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [mounted])

  // 进入视口自动静音播放，离开暂停；减弱动效模式交由手动开关控制
  useEffect(() => {
    if (!mounted || reducedMotion) return
    const element = videoRef.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          element.play().then(() => setPlaying(true)).catch(() => {})
        } else {
          element.pause()
          setPlaying(false)
        }
      },
      { threshold: 0.35 },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [mounted, reducedMotion])

  function toggleManualPlay() {
    if (!mounted) setMounted(true)
    const el = videoRef.current
    if (!el) return
    if (el.paused) {
      el.play().then(() => setPlaying(true)).catch(() => {})
    } else {
      el.pause()
      setPlaying(false)
    }
  }

  return (
    <figure className={className}>
      <div ref={containerRef} className="relative aspect-[9/16] overflow-hidden rounded-2xl bg-bg-soft shadow-sm ring-1 ring-line">
        {mounted ? (
          <video
            ref={videoRef}
            src={video}
            poster={poster}
            muted
            loop
            playsInline
            preload={eager ? 'metadata' : 'none'}
            className="size-full object-cover"
          />
        ) : (
          <img src={poster} alt="" loading="lazy" decoding="async" className="size-full object-cover" />
        )}
        {label ? (
          <span className="absolute top-2.5 left-2.5 inline-flex items-center gap-1 rounded-full bg-black/70 px-2.5 py-1 text-xs font-semibold text-white backdrop-blur">
            {label}
          </span>
        ) : null}
        {reducedMotion ? (
          <button
            type="button"
            onClick={toggleManualPlay}
            aria-label={playing ? common.pausePreview : common.playPreview}
            className="absolute right-2 bottom-2 grid size-11 place-items-center rounded-full bg-black/75 text-white backdrop-blur transition hover:bg-black"
          >
            {playing ? <Pause className="size-4" /> : <Play className="size-4 translate-x-0.5" />}
          </button>
        ) : null}
      </div>
      {credit ? <figcaption className="mt-2 truncate text-xs text-muted">{credit}</figcaption> : null}
    </figure>
  )
}
