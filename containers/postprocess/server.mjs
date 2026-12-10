// 成片后处理容器：ffmpeg 一次解码同时产出“带 AI 标识水印的成片 + 封面 + 预览短片”，再用 c2patool 写入 C2PA manifest。
// POST /process?label=<水印文字>&title=<文件名>&generator=<品牌>&model=<模型名>  body = mp4
//   → 200 multipart/form-data：video（mp4）、poster（jpg）、preview（mp4，无声、长边 480）、meta（JSON）
// GET /health → 200 { ok, signer }
// 单实例同时只处理一个任务，忙时返回 503 busy，由调用方（队列）重试。
import { spawn } from 'node:child_process'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createWriteStream, openAsBlob } from 'node:fs'
import { appendFile, copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const env = process.env
const PORT = Number(env.PORT || 8080)
const FFMPEG = env.FFMPEG || 'ffmpeg'
const FFPROBE = env.FFPROBE || 'ffprobe'
const C2PATOOL = env.C2PATOOL || 'c2patool'
const FONT_FILE = env.FONT_FILE || '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
const X264_PRESET = env.X264_PRESET || 'veryfast'
const FFMPEG_THREADS = Number(env.FFMPEG_THREADS || 1)
const MAX_INPUT_BYTES = Number(env.MAX_INPUT_BYTES || 32 * 1024 * 1024)
const MAX_OUTPUT_BYTES = Number(env.MAX_OUTPUT_BYTES || 24 * 1024 * 1024)
const MAX_DURATION_SECONDS = Number(env.MAX_DURATION_SECONDS || 120)
const JOB_TIMEOUT_MS = Number(env.JOB_TIMEOUT_MS || 300_000)
const PREVIEW_SECONDS = 3
const POSTER_AT_SECONDS = 1
const AI_SOURCE_TYPE = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia'

class HttpError extends Error {
  constructor(status, code, detail) {
    super(detail ? `${code}: ${detail}` : code)
    this.status = status
    this.code = code
  }
}

// 签名凭据只从环境变量（Worker secret）读取。c2patool 在没有凭据时会静默改用内置测试证书，
// 所以必须显式配置；只有 C2PA_ALLOW_TEST_CERT=1（本地/预发）才允许测试证书。
export function verifyPostprocessAuth(authHeader, envObj = env) {
  const expected = envObj?.POSTPROCESS_AUTH_TOKEN?.trim() || ''
  if (!expected) {
    if (envObj?.POSTPROCESS_ALLOW_UNAUTH === '1') return { ok: true }
    return { ok: false, status: 503, code: 'auth_not_configured' }
  }
  if (typeof authHeader !== 'string') return { ok: false, status: 401, code: 'unauthorized' }
  const match = authHeader.trim().match(/^Bearer\s+(\S+)$/i)
  if (!match) return { ok: false, status: 401, code: 'unauthorized' }
  const providedHash = createHash('sha256').update(match[1], 'utf8').digest()
  const expectedHash = createHash('sha256').update(expected, 'utf8').digest()
  if (!timingSafeEqual(providedHash, expectedHash)) return { ok: false, status: 401, code: 'unauthorized' }
  return { ok: true }
}

function redactSecrets(text, envObj = env) {
  let out = String(text ?? '')
  for (const raw of [envObj?.POSTPROCESS_AUTH_TOKEN, envObj?.C2PA_PRIVATE_KEY]) {
    const secret = raw?.trim()
    if (secret) out = out.split(secret).join('[REDACTED]')
  }
  return out
}

async function loadSigner(targetEnv = env) {
  const key = targetEnv.C2PA_PRIVATE_KEY?.trim()
  const cert = targetEnv.C2PA_SIGN_CERT?.trim()
  if (key && cert) {
    const dir = join(tmpdir(), 'c2pa-signer')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, 'key.pem'), key + '\n', { mode: 0o600 })
    await writeFile(join(dir, 'cert.pem'), cert + '\n', { mode: 0o600 })
    return {
      kind: 'configured',
      alg: targetEnv.C2PA_ALG || 'es256',
      privateKey: join(dir, 'key.pem'),
      signCert: join(dir, 'cert.pem'),
      taUrl: targetEnv.C2PA_TA_URL || undefined,
    }
  }
  if (targetEnv.C2PA_ALLOW_TEST_CERT === '1') return { kind: 'test' }
  return null
}

function run(cmd, args, { cwd, timeoutMs = JOB_TIMEOUT_MS, env: childEnv, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      return
    }
    const child = spawn(cmd, args, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)))
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    const onAbort = () => child.kill('SIGKILL')
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (err) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.on('close', (code, sig) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (code === 0) resolve(stdout)
      else reject(new Error(`${cmd} exited ${code ?? sig}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`))
    })
  })
}

// filtergraph 里的路径：反斜杠换成 /，冒号（Windows 盘符）和单引号转义
function filterPath(path) {
  return `'${path.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\''")}'`
}

async function probe(file, { ffprobeBin, maxDurationSeconds, childEnv, signal }) {
  let info
  try {
    info = JSON.parse(
      await run(
        ffprobeBin,
        [
          '-v',
          'error',
          '-protocol_whitelist',
          'file,pipe',
          '-f',
          'mov,mp4,m4a,3gp,3g2,mj2',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          file,
        ],
        { timeoutMs: 30_000, env: childEnv, signal },
      ),
    )
  } catch (err) {
    if (signal?.aborted) throw err
    throw new HttpError(422, 'invalid_video')
  }
  const video = info.streams?.find((s) => s.codec_type === 'video')
  const duration = Number(info.format?.duration)
  if (!video || !Number.isFinite(duration) || duration <= 0) throw new HttpError(422, 'invalid_video')
  if (duration > maxDurationSeconds) throw new HttpError(422, 'video_too_long', `${duration}s`)
  return { width: video.width, height: video.height, duration, hasAudio: info.streams.some((s) => s.codec_type === 'audio') }
}

// 在任务目录（cwd）里执行：读 input.mp4、label.txt，写 main.mp4、preview.mp4、poster.jpg。
// 线程数要显式给：容器里 nproc 看到的是宿主机核数，x264 按核数开线程会在小实例上爆内存。
// 实例只有 1/4–1/2 vCPU，实测单线程比双线程 CPU 时间和峰值内存都更低（.tmp/postprocess/bench-results.json，只在作者本机）。
export function decodeXmpBoxHeader(headerValue) {
  if (!headerValue) return null
  if (typeof headerValue !== 'string') throw new HttpError(400, 'invalid_xmp_box')
  const trimmed = headerValue.trim()
  if (!trimmed) return null
  if (trimmed.length > 24576 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    throw new HttpError(400, 'invalid_xmp_box')
  }
  const buf = Buffer.from(trimmed, 'base64')
  if (
    buf.length < 24 ||
    buf.readUInt32BE(0) !== buf.length ||
    buf[4] !== 0x75 ||
    buf[5] !== 0x75 ||
    buf[6] !== 0x69 ||
    buf[7] !== 0x64
  ) {
    throw new HttpError(400, 'invalid_xmp_box')
  }
  return buf
}

export function transcodeArgs({ labeled, duration, fontFile = FONT_FILE, preset = X264_PRESET, threads = FFMPEG_THREADS }) {
  const posterAt = duration <= 1.5 ? 0 : Math.min(POSTER_AT_SECONDS, duration / 2)
  // 水印：右下角半透明底框，字号随画面高度变化。文字走 textfile 避免 filtergraph 转义；
  // expansion=none 必须加，否则文字里的 % 会被当成 %{...} 展开，整行静默不画
  let head = "[0:v]scale='trunc(iw/2)*2':'trunc(ih/2)*2',"
  if (labeled) {
    head +=
      `drawtext=fontfile=${filterPath(fontFile)}:textfile=label.txt:expansion=none:fontcolor=white:fontsize=h/40:` +
      `box=1:boxcolor=black@0.45:boxborderw=h/160:x=w-tw-h/40:y=h-th-h/40,`
  }
  const longSide480 = "scale='if(gt(iw,ih),480,-2)':'if(gt(iw,ih),-2,480)'"
  const graph = [
    labeled ? `${head}split=3[main][pv][po]` : `${head}split=2[pv][po]`,
    `[pv]trim=duration=${PREVIEW_SECONDS},setpts=PTS-STARTPTS,fps=15,${longSide480}[preview]`,
    `[po]trim=start=${posterAt},setpts=PTS-STARTPTS[poster]`,
  ].join(';')
  const x264 = ['-c:v', 'libx264', '-preset', preset, '-threads', String(threads), '-pix_fmt', 'yuv420p']
  return [
    ...[
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-filter_threads',
      '1',
      '-protocol_whitelist',
      'file,pipe',
      '-f',
      'mov,mp4,m4a,3gp,3g2,mj2',
      '-i',
      'input.mp4',
      '-filter_complex',
      graph,
    ],
    ...(labeled ? ['-map', '[main]', '-map', '0:a?', ...x264, '-crf', '20', '-c:a', 'copy', '-movflags', '+faststart', 'main.mp4'] : []),
    ...['-map', '[preview]', '-an', ...x264, '-crf', '30', '-movflags', '+faststart', 'preview.mp4'],
    ...['-map', '[poster]', '-frames:v', '1', '-q:v', '3', 'poster.jpg'],
  ]
}

async function transcode(dir, label, meta, { ffmpegBin, fontFile, x264Preset, ffmpegThreads, jobTimeoutMs, childEnv, signal }) {
  if (label) {
    await writeFile(join(dir, 'label.txt'), label)
  } else {
    await copyFile(join(dir, 'input.mp4'), join(dir, 'main.mp4'))
  }
  await run(
    ffmpegBin,
    transcodeArgs({ labeled: Boolean(label), duration: meta.duration, fontFile, preset: x264Preset, threads: ffmpegThreads }),
    { cwd: dir, timeoutMs: jobTimeoutMs, env: childEnv, signal },
  )
}

async function sign(dir, file, out, { title, generator, model }, { signer, c2patoolBin, jobTimeoutMs, childEnv, signal }) {
  const manifest = {
    claim_generator_info: [{ name: generator, version: '1' }],
    title,
    assertions: [
      {
        label: 'c2pa.actions',
        data: {
          actions: [
            { action: 'c2pa.created', digitalSourceType: AI_SOURCE_TYPE, ...(model ? { softwareAgent: { name: model } } : {}) },
          ],
        },
      },
    ],
  }
  if (signer.kind === 'configured') {
    Object.assign(manifest, { alg: signer.alg, private_key: signer.privateKey, sign_cert: signer.signCert })
    if (signer.taUrl) manifest.ta_url = signer.taUrl
  }
  const manifestFile = join(dir, `${out}.manifest.json`)
  await writeFile(manifestFile, JSON.stringify(manifest))
  await run(c2patoolBin, [file, '-m', manifestFile, '-o', out, '-f'], { cwd: dir, timeoutMs: jobTimeoutMs, env: childEnv, signal })
}

async function processJob(req, res, url, ctx) {
  if (!ctx.signer) throw new HttpError(500, 'c2pa_not_configured')
  const length = Number(req.headers['content-length'] || 0)
  if (length > ctx.maxInputBytes) throw new HttpError(413, 'input_too_large')
  const xmpBox = decodeXmpBoxHeader(req.headers['x-xmp-box-base64'])
  const label = (url.searchParams.get('label') || '').slice(0, 80)
  const title = (url.searchParams.get('title') || 'video.mp4').replace(/[^\w.-]/g, '_').slice(0, 80)
  const generator = (url.searchParams.get('generator') || 'video-template').slice(0, 80)
  const model = (url.searchParams.get('model') || '').slice(0, 80)

  const dir = join(tmpdir(), `job-${randomUUID()}`)
  await mkdir(dir, { recursive: true })
  const t0 = performance.now()
  try {
    let received = 0
    const input = join(dir, 'input.mp4')
    await pipeline(
      req,
      async function* (source) {
        for await (const chunk of source) {
          received += chunk.length
          if (received > ctx.maxInputBytes) throw new HttpError(413, 'input_too_large')
          yield chunk
        }
      },
      createWriteStream(input),
      { signal: ctx.signal },
    )
    const meta = await probe(input, ctx)
    const t1 = performance.now()
    await transcode(dir, label, meta, ctx)
    await rm(input, { force: true })
    if (xmpBox) await appendFile(join(dir, 'main.mp4'), xmpBox)
    const t2 = performance.now()
    const stem = title.replace(/\.mp4$/i, '')
    await sign(dir, 'main.mp4', 'video.mp4', { title, generator, model }, ctx)
    await sign(dir, 'preview.mp4', 'preview.signed.mp4', { title: `${stem}-preview.mp4`, generator, model }, ctx)
    await sign(dir, 'poster.jpg', 'poster.signed.jpg', { title: `${stem}-poster.jpg`, generator, model }, ctx)
    await Promise.all([
      rm(join(dir, 'main.mp4'), { force: true }),
      rm(join(dir, 'preview.mp4'), { force: true }),
      rm(join(dir, 'poster.jpg'), { force: true }),
    ])
    const t3 = performance.now()

    const files = { video: 'video.mp4', preview: 'preview.signed.mp4', poster: 'poster.signed.jpg' }
    const sizes = {}
    for (const [k, f] of Object.entries(files)) sizes[k] = (await stat(join(dir, f))).size
    if (sizes.video > ctx.maxOutputBytes) throw new HttpError(413, 'output_too_large')
    const form = new FormData()
    form.set('video', await openAsBlob(join(dir, files.video), { type: 'video/mp4' }), files.video)
    form.set('preview', await openAsBlob(join(dir, files.preview), { type: 'video/mp4' }), 'preview.mp4')
    form.set('poster', await openAsBlob(join(dir, files.poster), { type: 'image/jpeg' }), 'poster.jpg')
    form.set(
      'meta',
      JSON.stringify({
        input: { bytes: received, ...meta },
        sizes,
        labeled: Boolean(label),
        c2pa: { signer: ctx.signer.kind, digitalSourceType: AI_SOURCE_TYPE },
        ms: { probe: Math.round(t1 - t0), transcode: Math.round(t2 - t1), sign: Math.round(t3 - t2), total: Math.round(t3 - t0) },
      }),
    )
    // 流式输出 multipart（省略 content-length 以走 chunked 绕过 Cloud Run 32 MiB 响应上限），读完再删临时目录
    const body = new Response(form)
    res.writeHead(200, { 'content-type': body.headers.get('content-type') })
    try {
      await pipeline(Readable.fromWeb(body.body), res, { signal: ctx.signal })
    } catch (err) {
      if (err?.code === 'ERR_STREAM_PREMATURE_CLOSE' || ctx.signal?.aborted) return
      throw err
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function sendJson(res, status, body, closeReq = null) {
  const headers = { 'content-type': 'application/json' }
  if (closeReq && status >= 400 && !closeReq.complete) {
    headers.connection = 'close'
    res.once('finish', () => setTimeout(() => { if (!closeReq.destroyed) closeReq.destroy() }, 200).unref())
  }
  res.writeHead(status, headers).end(JSON.stringify(body))
}

export function createPostprocessHandler(overrides = {}) {
  const targetEnv = overrides.env ?? env
  const ffmpegBin = overrides.ffmpeg ?? targetEnv.FFMPEG ?? FFMPEG
  const ffprobeBin = overrides.ffprobe ?? targetEnv.FFPROBE ?? FFPROBE
  const c2patoolBin = overrides.c2patool ?? targetEnv.C2PATOOL ?? C2PATOOL
  const fontFile = overrides.fontFile ?? targetEnv.FONT_FILE ?? FONT_FILE
  const x264Preset = overrides.x264Preset ?? targetEnv.X264_PRESET ?? X264_PRESET
  const ffmpegThreads = Number(overrides.ffmpegThreads ?? targetEnv.FFMPEG_THREADS ?? FFMPEG_THREADS)
  const maxInputBytes = Number(overrides.maxInputBytes ?? targetEnv.MAX_INPUT_BYTES ?? MAX_INPUT_BYTES)
  const maxOutputBytes = Number(overrides.maxOutputBytes ?? targetEnv.MAX_OUTPUT_BYTES ?? MAX_OUTPUT_BYTES)
  const maxDurationSeconds = Number(overrides.maxDurationSeconds ?? targetEnv.MAX_DURATION_SECONDS ?? MAX_DURATION_SECONDS)
  const jobTimeoutMs = Number(overrides.jobTimeoutMs ?? targetEnv.JOB_TIMEOUT_MS ?? JOB_TIMEOUT_MS)
  const childEnv = {
    PATH: targetEnv.PATH ?? process.env.PATH,
    HOME: tmpdir(),
    TMPDIR: tmpdir(),
    TEMP: tmpdir(),
    TMP: tmpdir(),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  }

  let busy = false
  let signerPromise = overrides.signer !== undefined ? Promise.resolve(overrides.signer) : null
  const getSigner = () => (signerPromise ??= loadSigner(targetEnv))

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://container')
    if (req.method === 'GET' && url.pathname === '/health') {
      const currentSigner = await getSigner()
      const expected = targetEnv.POSTPROCESS_AUTH_TOKEN?.trim() || ''
      const allowUnauth = targetEnv.POSTPROCESS_ALLOW_UNAUTH === '1'
      return sendJson(res, 200, {
        ok: true,
        signer: currentSigner?.kind ?? null,
        auth: expected ? 'bearer' : allowUnauth ? 'disabled' : 'missing',
      })
    }
    if (req.method !== 'POST' || url.pathname !== '/process') return sendJson(res, 404, { error: 'not_found' })
    const auth = verifyPostprocessAuth(req.headers.authorization, targetEnv)
    if (!auth.ok) {
      return sendJson(res, auth.status, { error: auth.code }, req)
    }
    if (busy) {
      return sendJson(res, 503, { error: 'busy' }, req)
    }
    busy = true
    const controller = new AbortController()
    const jobTimer = setTimeout(() => controller.abort(new Error('job_timeout')), jobTimeoutMs)
    const onClose = () => {
      if (!res.writableEnded) controller.abort(new Error('client_disconnected'))
    }
    res.on('close', onClose)
    try {
      const currentSigner = await getSigner()
      await processJob(req, res, url, {
        signer: currentSigner,
        ffmpegBin,
        ffprobeBin,
        c2patoolBin,
        fontFile,
        x264Preset,
        ffmpegThreads,
        maxInputBytes,
        maxOutputBytes,
        maxDurationSeconds,
        jobTimeoutMs,
        childEnv,
        signal: controller.signal,
      })
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500
      if (status >= 500) console.error('[postprocess]', redactSecrets(err?.stack || String(err), targetEnv))
      if (!res.headersSent) {
        sendJson(
          res,
          status,
          { error: err instanceof HttpError ? err.code : 'postprocess_failed' },
          !req.complete ? req : null,
        )
      } else if (!res.writableEnded) {
        res.destroy()
      }
    } finally {
      clearTimeout(jobTimer)
      res.off('close', onClose)
      busy = false
    }
  }
}

export function createPostprocessServer(overrides = {}) {
  return createServer(createPostprocessHandler(overrides))
}

if (import.meta.main) {
  const initialSigner = await loadSigner(env)
  const server = createPostprocessServer({ signer: initialSigner })
  server.listen(PORT, '0.0.0.0', () =>
    console.log(`[postprocess] listening on 0.0.0.0:${PORT}, signer=${initialSigner?.kind ?? 'missing'}`),
  )
  const shutdown = () => server.close(() => process.exit(0))
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}
