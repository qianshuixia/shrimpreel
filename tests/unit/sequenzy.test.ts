import { afterEach, describe, expect, it, vi } from 'vitest'
import { emailConfig } from '#/server/email'
import { createSequenzyMailer, SEQUENZY_ENDPOINT } from '#/server/sequenzy'

const SITE_URL = 'https://example.test/'

describe('Sequenzy email channel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('selects sequenzy when SEQUENZY_API_KEY and EMAIL_FROM are set without RESEND_API_KEY', () => {
    const cfg = emailConfig({
      EMAIL_FROM: 'noreply@example.test',
      SEQUENZY_API_KEY: ' seq_live_test\n',
      SITE_URL,
    } as unknown as Env)
    expect(cfg?.provider).toBe('sequenzy')
  })

  it('posts transactional payload and returns emailSendId', async () => {
    let url = ''
    let init: RequestInit | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, opts?: RequestInit) => {
        url = String(input)
        init = opts
        return new Response(JSON.stringify({ success: true, emailSendId: 'send_abc' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }),
    )

    const mailer = createSequenzyMailer('seq_live_test')
    const result = await mailer.send({
      from: { email: 'noreply@example.com', name: 'ShrimpReel' },
      to: 'user@example.com',
      subject: 'Hello',
      text: 'Hello',
      html: '<p>Hello</p>',
      replyTo: 'support@example.com',
    })

    expect(url).toBe(SEQUENZY_ENDPOINT)
    expect(result.messageId).toBe('send_abc')
    expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe('Bearer seq_live_test')
    expect(JSON.parse(String(init?.body))).toEqual({
      from: 'ShrimpReel <noreply@example.com>',
      to: 'user@example.com',
      subject: 'Hello',
      body: '<p>Hello</p>',
      replyTo: 'support@example.com',
    })
  })

  it('maps 429 to retryable code and redacts API key in errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ success: false, error: 'rate limit seq_live_secret' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    )

    const mailer = createSequenzyMailer('seq_live_secret')
    await expect(
      mailer.send({
        from: { email: 'noreply@example.com', name: 'ShrimpReel' },
        to: 'user@example.com',
        subject: 'Hello',
        text: 'Hello',
        html: '<p>Hello</p>',
        replyTo: 'support@example.com',
      }),
    ).rejects.toSatisfy((err: Error & { code?: string }) => {
      return err.code === 'E_RATE_LIMIT_EXCEEDED' && !err.message.includes('seq_live_secret')
    })
  })
})
