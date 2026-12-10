export interface PostprocessRequest {
  baseUrl: string
  authToken: string
  video: Uint8Array | ArrayBuffer
  label?: string
  title?: string
  generator?: string
  model?: string
  xmpBox?: Uint8Array
  timeoutMs?: number
  fetcher?: typeof fetch
}

export function resolvePostprocessConfig(
  env: { POSTPROCESS_URL?: string; POSTPROCESS_AUTH_TOKEN?: string; POSTPROCESS_EXPIRES_AT?: string },
  nowMs = Date.now(),
): { baseUrl: string; authToken: string } | null {
  const baseUrl = env.POSTPROCESS_URL?.trim() || ''
  const authToken = env.POSTPROCESS_AUTH_TOKEN?.trim() || ''
  if (!baseUrl || !authToken) return null
  try {
    const url = new URL(baseUrl)
    if (url.protocol !== 'https:' || url.username || url.password) return null
  } catch {
    return null
  }
  const expiresRaw = env.POSTPROCESS_EXPIRES_AT?.trim()
  if (expiresRaw) {
    const exp = Date.parse(expiresRaw)
    if (!Number.isFinite(exp) || nowMs >= exp) return null
  }
  return { baseUrl, authToken }
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)))
  }
  return btoa(parts.join(''))
}

export interface PostprocessResult {
  video: Uint8Array
  preview: Uint8Array
  poster: Uint8Array
  meta: Record<string, unknown>
}

export function isRetryablePostprocessStatus(status: number | null): boolean {
  if (status === null) return true
  return status === 429 || status === 503 || status >= 500
}

export class PostprocessClientError extends Error {
  readonly status: number | null
  readonly code: string
  readonly retryable: boolean

  constructor(code: string, status: number | null, message?: string) {
    super(message || (status !== null ? `postprocess ${code} (${status})` : `postprocess ${code}`))
    this.name = 'PostprocessClientError'
    this.status = status
    this.code = code
    this.retryable = isRetryablePostprocessStatus(status)
  }
}

async function readBinaryPart(entry: FormDataEntryValue | null, name: string): Promise<Uint8Array> {
  if (!entry || typeof entry === 'string') {
    throw new PostprocessClientError(`missing_${name}`, 502)
  }
  return new Uint8Array(await entry.arrayBuffer())
}

async function readMetaPart(entry: FormDataEntryValue | null): Promise<Record<string, unknown>> {
  if (!entry) {
    throw new PostprocessClientError('missing_meta', 502)
  }
  const text = typeof entry === 'string' ? entry : await entry.text()
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PostprocessClientError('invalid_meta', 502)
    }
    return parsed as Record<string, unknown>
  } catch (err) {
    if (err instanceof PostprocessClientError) throw err
    throw new PostprocessClientError('invalid_meta', 502)
  }
}

export async function callPostprocessService(input: PostprocessRequest): Promise<PostprocessResult> {
  const baseUrl = input.baseUrl.replace(/\/+$/, '')
  const params = new URLSearchParams()
  if (input.label) params.set('label', input.label)
  if (input.title) params.set('title', input.title)
  if (input.generator) params.set('generator', input.generator)
  if (input.model) params.set('model', input.model)
  const query = params.toString()
  const url = `${baseUrl}/process${query ? `?${query}` : ''}`

  const fetcher = input.fetcher ?? fetch
  const controller = new AbortController()
  let timedOut = false
  const timeoutMs = input.timeoutMs ?? 300_000
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          controller.abort()
        }, timeoutMs)
      : null

  let res: Response
  try {
    const payload =
      input.video instanceof ArrayBuffer
        ? new Uint8Array(input.video)
        : new Uint8Array(input.video.buffer, input.video.byteOffset, input.video.byteLength)
    const headers: Record<string, string> = {
      authorization: `Bearer ${input.authToken}`,
      'content-type': 'video/mp4',
    }
    if (input.xmpBox && input.xmpBox.byteLength > 0) {
      headers['x-xmp-box-base64'] = uint8ArrayToBase64(input.xmpBox)
    }
    res = await fetcher(url, {
      method: 'POST',
      headers,
      body: new Blob([payload as Uint8Array<ArrayBuffer>], { type: 'video/mp4' }),
      signal: controller.signal,
    })

    if (!res.ok) {
      let code = `http_${res.status}`
      try {
        const body = (await res.json()) as { error?: unknown }
        if (typeof body?.error === 'string' && body.error) code = body.error
      } catch {
        // ignore non-JSON error body
      }
      throw new PostprocessClientError(code, res.status)
    }

    const form = await res.formData()
    const [video, preview, poster, meta] = await Promise.all([
      readBinaryPart(form.get('video'), 'video'),
      readBinaryPart(form.get('preview'), 'preview'),
      readBinaryPart(form.get('poster'), 'poster'),
      readMetaPart(form.get('meta')),
    ])
    return { video, preview, poster, meta }
  } catch (err) {
    if (err instanceof PostprocessClientError) throw err
    if (timedOut || (err instanceof Error && err.name === 'TimeoutError')) {
      throw new PostprocessClientError('timeout', null, 'postprocess request timed out')
    }
    throw new PostprocessClientError(
      'network_error',
      null,
      err instanceof Error ? err.message : 'postprocess network error',
    )
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}
