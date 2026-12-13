import type { Mailer } from './email'

// Optional Sequenzy transactional email channel: when SEQUENZY_API_KEY and EMAIL_FROM are set
// (and RESEND_API_KEY is not set), transactional emails are sent via Sequenzy instead of send_email binding.
// Thrown errors carry `code` matching RETRYABLE_CODES semantics in email.ts (429, 5xx, network errors retry;
// other 4xx fail immediately) and redact the API key.
// https://sequenzy.com/docs/api/transactional

export const SEQUENZY_ENDPOINT = 'https://api.sequenzy.com/api/v1/transactional/send'

function sendError(code: string, message: string, apiKey: string) {
  return Object.assign(new Error(message.split(apiKey).join('***').slice(0, 300)), { code })
}

export function createSequenzyMailer(apiKey: string): Mailer {
  return {
    async send({ from, to, subject, html, replyTo }) {
      let response: Response
      try {
        response = await fetch(SEQUENZY_ENDPOINT, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: `${from.name} <${from.email}>`,
            to,
            subject,
            body: html,
            replyTo,
          }),
          signal: AbortSignal.timeout(15_000),
        })
      } catch (error) {
        throw sendError(
          'E_INTERNAL_SERVER_ERROR',
          `sequenzy network error: ${error instanceof Error ? error.message : String(error)}`,
          apiKey,
        )
      }
      const body = (await response.json().catch(() => null)) as {
        success?: unknown
        emailSendId?: unknown
        error?: unknown
      } | null
      if (response.ok && body?.success !== false) {
        if (typeof body?.emailSendId !== 'string' || !body.emailSendId) {
          throw sendError('E_INTERNAL_SERVER_ERROR', 'sequenzy: missing emailSendId in response', apiKey)
        }
        return { messageId: body.emailSendId }
      }
      const detail = `http_${response.status}: ${typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`}`
      if (response.status === 429) {
        throw sendError('E_RATE_LIMIT_EXCEEDED', detail, apiKey)
      }
      if (response.status >= 500) {
        throw sendError('E_INTERNAL_SERVER_ERROR', detail, apiKey)
      }
      throw sendError(`E_SEQUENZY_${response.status}`, detail, apiKey)
    },
  }
}
