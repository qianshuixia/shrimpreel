import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error -- JS module without declaration file
import { createPostprocessServer, decodeXmpBoxHeader, transcodeArgs, verifyPostprocessAuth } from '../../containers/postprocess/server.mjs'
import { buildXmpBox, buildXmpPacket, parseXmpAiInfo, readXmpFromBlob } from '../../src/lib/xmp.ts'
import { callPostprocessService, PostprocessClientError, resolvePostprocessConfig } from '../../src/server/postprocess-client.ts'

const C2PATOOL = process.env.C2PATOOL || 'c2patool'

const servers: Server[] = []

async function startServer(server: Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('unexpected server address')
  return `http://127.0.0.1:${addr.port}`
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
})

function hasCommand(cmd: string): boolean {
  try {
    execFileSync(cmd, ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    try {
      execFileSync(cmd, ['--version'], { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  }
}

describe('verifyPostprocessAuth', () => {
  it('fails closed with 503 when token is empty and unauth is not enabled', () => {
    expect(verifyPostprocessAuth('Bearer anything', {})).toEqual({
      ok: false,
      status: 503,
      code: 'auth_not_configured',
    })
    expect(verifyPostprocessAuth(undefined, { POSTPROCESS_AUTH_TOKEN: '   ' })).toEqual({
      ok: false,
      status: 503,
      code: 'auth_not_configured',
    })
  })

  it('allows requests when token is empty and POSTPROCESS_ALLOW_UNAUTH=1', () => {
    expect(verifyPostprocessAuth(undefined, { POSTPROCESS_ALLOW_UNAUTH: '1' })).toEqual({ ok: true })
  })

  it('validates Bearer token without throwing RangeError on mismatched lengths or unicode', () => {
    const envObj = { POSTPROCESS_AUTH_TOKEN: 'secret-token-123' }
    expect(verifyPostprocessAuth('Bearer secret-token-123', envObj)).toEqual({ ok: true })
    expect(verifyPostprocessAuth('bearer secret-token-123', envObj)).toEqual({ ok: true })
    expect(verifyPostprocessAuth(undefined, envObj)).toEqual({ ok: false, status: 401, code: 'unauthorized' })
    expect(verifyPostprocessAuth('Basic c2VjcmV0', envObj)).toEqual({ ok: false, status: 401, code: 'unauthorized' })
    expect(verifyPostprocessAuth('Bearer secret-token-999', envObj)).toEqual({ ok: false, status: 401, code: 'unauthorized' })
    expect(verifyPostprocessAuth('Bearer short', envObj)).toEqual({ ok: false, status: 401, code: 'unauthorized' })
    expect(verifyPostprocessAuth('Bearer much-longer-token-than-expected-value', envObj)).toEqual({
      ok: false,
      status: 401,
      code: 'unauthorized',
    })
    expect(verifyPostprocessAuth('Bearer 密码令牌🚀', envObj)).toEqual({ ok: false, status: 401, code: 'unauthorized' })
  })
})

describe('transcodeArgs', () => {
  it('builds unlabeled filtergraph with even-dimension scale, split=2, without drawtext, and skips main.mp4', () => {
    const args = transcodeArgs({ labeled: false, duration: 4, fontFile: '/fonts/DejaVuSans-Bold.ttf' })
    const fcIndex = args.indexOf('-filter_complex')
    expect(fcIndex).toBeGreaterThan(-1)
    const graph = args[fcIndex + 1]
    expect(graph).toContain("scale='trunc(iw/2)*2':'trunc(ih/2)*2',split=2[pv][po]")
    expect(graph).not.toContain('drawtext=')
    expect(args).not.toContain('main.mp4')
    expect(args).toContain('-nostdin')
    expect(args).toContain('-protocol_whitelist')
  })

  it('builds labeled filtergraph with expansion=none and split=3', () => {
    const args = transcodeArgs({ labeled: true, duration: 4, fontFile: 'C:\\fonts\\test.ttf' })
    const fcIndex = args.indexOf('-filter_complex')
    const graph = args[fcIndex + 1]
    expect(graph).toContain('drawtext=')
    expect(graph).toContain('expansion=none')
    expect(graph).toContain('split=3[main][pv][po]')
    expect(args).toContain('main.mp4')
  })
})

describe('postprocess HTTP server auth & health', () => {
  it('serves GET /health 200 without auth header and enforces POST /process auth', async () => {
    const baseUrl = await startServer(
      createPostprocessServer({
        env: { POSTPROCESS_AUTH_TOKEN: 'unit-test-token' },
        signer: { kind: 'test' },
      }),
    )

    const healthRes = await fetch(`${baseUrl}/health`)
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toEqual({ ok: true, signer: 'test', auth: 'bearer' })

    for (const authHeader of [
      undefined,
      'Basic abc',
      'Bearer unit-test-tokex',
      'Bearer short',
      'Bearer very-long-invalid-token-string',
      'Bearer \u00e9\u00e0\u00fc',
    ]) {
      const res = await fetch(`${baseUrl}/process`, {
        method: 'POST',
        headers: authHeader ? { authorization: authHeader } : undefined,
        body: new Uint8Array([1, 2, 3]),
      })
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'unauthorized' })
    }
  })

  it('fails closed with 503 on POST /process when auth is unconfigured', async () => {
    const baseUrl = await startServer(
      createPostprocessServer({
        env: {},
        signer: { kind: 'test' },
      }),
    )

    const healthRes = await fetch(`${baseUrl}/health`)
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toEqual({ ok: true, signer: 'test', auth: 'missing' })

    const res = await fetch(`${baseUrl}/process`, {
      method: 'POST',
      body: new Uint8Array([1, 2, 3]),
    })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'auth_not_configured' })
  })

  it('omits detail from 500 error JSON responses', async () => {
    const baseUrl = await startServer(
      createPostprocessServer({
        env: { POSTPROCESS_AUTH_TOKEN: 'unit-test-token' },
        signer: null,
      }),
    )

    const res = await fetch(`${baseUrl}/process`, {
      method: 'POST',
      headers: { authorization: 'Bearer unit-test-token' },
      body: new Uint8Array([1, 2, 3]),
    })
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body).toEqual({ error: 'c2pa_not_configured' })
    expect(body).not.toHaveProperty('detail')
  })

  it('returns 400 invalid_xmp_box for malformed x-xmp-box-base64 headers', async () => {
    const baseUrl = await startServer(
      createPostprocessServer({
        env: { POSTPROCESS_AUTH_TOKEN: 'unit-test-token' },
        signer: { kind: 'test' },
      }),
    )

    expect(decodeXmpBoxHeader(undefined)).toBeNull()
    expect(() => decodeXmpBoxHeader('A'.repeat(24577))).toThrow('invalid_xmp_box')

    const badBox = new Uint8Array(24)
    new DataView(badBox.buffer).setUint32(0, 24)
    badBox.set([0x66, 0x74, 0x79, 0x70], 4) // 'ftyp' instead of 'uuid'
    const badHeaders = [
      'not-base64!!!',
      Buffer.from('too-short').toString('base64'),
      Buffer.from(badBox).toString('base64'),
    ]

    for (const headerVal of badHeaders) {
      const res = await fetch(`${baseUrl}/process`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer unit-test-token',
          'x-xmp-box-base64': headerVal,
        },
        body: new Uint8Array([1, 2, 3]),
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'invalid_xmp_box' })
    }
  })
})

describe('resolvePostprocessConfig', () => {
  it('returns null when missing URL/token or at/after POSTPROCESS_EXPIRES_AT', () => {
    const expiry = '2027-02-10T00:00:00Z'
    const expMs = Date.parse(expiry)
    expect(resolvePostprocessConfig({ POSTPROCESS_URL: 'https://pp.example', POSTPROCESS_AUTH_TOKEN: 'tok', POSTPROCESS_EXPIRES_AT: expiry }, expMs - 1)).toEqual({
      baseUrl: 'https://pp.example',
      authToken: 'tok',
    })
    expect(resolvePostprocessConfig({ POSTPROCESS_URL: 'https://pp.example', POSTPROCESS_AUTH_TOKEN: 'tok', POSTPROCESS_EXPIRES_AT: expiry }, expMs)).toBeNull()
    expect(resolvePostprocessConfig({ POSTPROCESS_URL: 'https://pp.example', POSTPROCESS_AUTH_TOKEN: 'tok', POSTPROCESS_EXPIRES_AT: expiry }, expMs + 1000)).toBeNull()
    expect(resolvePostprocessConfig({ POSTPROCESS_URL: '', POSTPROCESS_AUTH_TOKEN: 'tok' })).toBeNull()
    expect(resolvePostprocessConfig({ POSTPROCESS_URL: 'https://pp.example', POSTPROCESS_AUTH_TOKEN: '  ' })).toBeNull()
    expect(resolvePostprocessConfig({ POSTPROCESS_URL: 'https://pp.example', POSTPROCESS_AUTH_TOKEN: 'tok', POSTPROCESS_EXPIRES_AT: 'not-a-date' })).toBeNull()
    expect(resolvePostprocessConfig({ POSTPROCESS_URL: 'http://pp.example', POSTPROCESS_AUTH_TOKEN: 'tok' })).toBeNull()
    expect(resolvePostprocessConfig({ POSTPROCESS_URL: 'https://user:password@pp.example', POSTPROCESS_AUTH_TOKEN: 'tok' })).toBeNull()
  })
})

describe('callPostprocessService', () => {
  it('sends Bearer header and parses multipart/form-data response', async () => {
    let seenAuth = ''
    let seenTitle = ''
    const baseUrl = await startServer(
      createServer(async (req, res) => {
        seenAuth = req.headers.authorization || ''
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        seenTitle = url.searchParams.get('title') || ''
        for await (const _chunk of req) {
          // drain
        }
        const form = new FormData()
        form.set('video', new Blob([new Uint8Array([10, 20, 30])], { type: 'video/mp4' }), 'video.mp4')
        form.set('preview', new Blob([new Uint8Array([40, 50])], { type: 'video/mp4' }), 'preview.mp4')
        form.set('poster', new Blob([new Uint8Array([60, 70, 80, 90])], { type: 'image/jpeg' }), 'poster.jpg')
        form.set('meta', JSON.stringify({ labeled: false, c2pa: { signer: 'test' } }))
        const body = new Response(form)
        const buf = Buffer.from(await body.arrayBuffer())
        res.writeHead(200, { 'content-type': body.headers.get('content-type')!, 'content-length': buf.length }).end(buf)
      }),
    )

    const result = await callPostprocessService({
      baseUrl,
      authToken: 'client-secret',
      video: new Uint8Array([1, 2, 3]),
      title: 'clip.mp4',
    })

    expect(seenAuth).toBe('Bearer client-secret')
    expect(seenTitle).toBe('clip.mp4')
    expect(Array.from(result.video)).toEqual([10, 20, 30])
    expect(Array.from(result.preview)).toEqual([40, 50])
    expect(Array.from(result.poster)).toEqual([60, 70, 80, 90])
    expect(result.meta).toEqual({ labeled: false, c2pa: { signer: 'test' } })
  })

  it('maps 503 to retryable=true and 401 to retryable=false', async () => {
    const baseUrl = await startServer(
      createServer((req, res) => {
        req.resume()
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const status = url.searchParams.get('title') === 'unauth' ? 401 : 503
        const error = status === 401 ? 'unauthorized' : 'busy'
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error }))
      }),
    )

    await expect(
      callPostprocessService({ baseUrl, authToken: 't', video: new Uint8Array([1]), title: 'busy' }),
    ).rejects.toMatchObject({
      name: 'PostprocessClientError',
      status: 503,
      code: 'busy',
      retryable: true,
    } satisfies Partial<PostprocessClientError>)

    await expect(
      callPostprocessService({ baseUrl, authToken: 't', video: new Uint8Array([1]), title: 'unauth' }),
    ).rejects.toMatchObject({
      name: 'PostprocessClientError',
      status: 401,
      code: 'unauthorized',
      retryable: false,
    } satisfies Partial<PostprocessClientError>)
  })

  it('aborts and throws retryable timeout error when response body stalls after 200 headers', async () => {
    const baseUrl = await startServer(
      createServer(async (req, res) => {
        for await (const _chunk of req) {
          // drain
        }
        res.writeHead(200, { 'content-type': 'multipart/form-data; boundary=stalled' })
        res.write('--stalled\r\nContent-Disposition: form-data; name="video"\r\n\r\n')
        // intentionally keep connection open without finishing body
      }),
    )

    await expect(
      callPostprocessService({
        baseUrl,
        authToken: 't',
        video: new Uint8Array([1]),
        timeoutMs: 80,
      }),
    ).rejects.toMatchObject({
      name: 'PostprocessClientError',
      status: null,
      code: 'timeout',
      retryable: true,
    } satisfies Partial<PostprocessClientError>)
  })
})

describe('postprocess integration', () => {
  const canRunIntegration = hasCommand('ffmpeg') && hasCommand('ffprobe') && hasCommand(C2PATOOL)

  it.skipIf(!canRunIntegration)(
    'processes an odd-dimension 1s synthetic MP4 with chunked streaming, C2PA test cert, and cleans up tmp job-* dir',
    async () => {
      const mp4 = execFileSync(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=321x241:rate=15', '-c:v', 'libx264', '-pix_fmt', 'yuv444p', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov', 'pipe:1'],
        { maxBuffer: 5 * 1024 * 1024 },
      )

      const tmpBefore = new Set((await readdir(tmpdir())).filter((name) => name.startsWith('job-')))
      const baseUrl = await startServer(
        createPostprocessServer({
          env: {
            POSTPROCESS_AUTH_TOKEN: 'integration-secret',
            C2PA_ALLOW_TEST_CERT: '1',
            C2PATOOL,
            FFMPEG: 'ffmpeg',
            FFPROBE: 'ffprobe',
          },
        }),
      )

      const xmpBox = buildXmpBox(
        buildXmpPacket({
          generationId: 'gen_test_1234',
          brand: 'TestBrand',
          model: 'TestModel',
          provider: 'test-provider',
          createdAt: '2026-11-16T00:00:00Z',
          verifyUrl: 'https://example.com/verify?id=gen_test_1234',
        }),
      )

      let seenTransferEncoding: string | null = null
      let seenContentLength: string | null = null
      const result = await callPostprocessService({
        baseUrl,
        authToken: 'integration-secret',
        video: new Uint8Array(mp4),
        title: 'synthetic.mp4',
        generator: 'vitest',
        model: 'test-model',
        xmpBox,
        timeoutMs: 60_000,
        fetcher: async (input, init) => {
          const res = await fetch(input, init)
          seenTransferEncoding = res.headers.get('transfer-encoding')
          seenContentLength = res.headers.get('content-length')
          return res
        },
      })

      expect(seenTransferEncoding).toBe('chunked')
      expect(seenContentLength).toBeNull()
      expect(result.video.byteLength).toBeGreaterThan(0)
      expect(result.preview.byteLength).toBeGreaterThan(0)
      expect(result.poster.byteLength).toBeGreaterThan(0)
      expect(result.meta.labeled).toBe(false)
      expect((result.meta.c2pa as { signer?: string }).signer).toBe('test')

      // Verify both XMP and C2PA validation succeed simultaneously
      const xml = await readXmpFromBlob(new Blob([result.video as Uint8Array<ArrayBuffer>]))
      expect(xml).not.toBeNull()
      expect(parseXmpAiInfo(xml!)).toMatchObject({ generationId: 'gen_test_1234' })

      const verifyDir = await mkdtemp(join(tmpdir(), 'c2pa-verify-'))
      try {
        const outPath = join(verifyDir, 'out.mp4')
        await writeFile(outPath, result.video)
        const c2paJson = JSON.parse(execFileSync(C2PATOOL, [outPath], { encoding: 'utf8' }))
        expect(c2paJson.validation_state).toBe('Valid')
      } finally {
        await rm(verifyDir, { recursive: true, force: true })
      }

      await vi.waitFor(
        async () => {
          const tmpAfter = (await readdir(tmpdir())).filter((name) => name.startsWith('job-') && !tmpBefore.has(name))
          expect(tmpAfter).toEqual([])
        },
        { timeout: 2000, interval: 25 },
      )
      expect(join(tmpdir(), 'job-check')).toContain('job-check')
    },
    60_000,
  )
})
