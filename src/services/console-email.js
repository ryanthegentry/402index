import { redactSecrets } from './outcomes-sync.js'

const RESEND_API_URL = 'https://api.resend.com/emails'
const DEFAULT_EMAIL_TIMEOUT_MS = 8_000
const MAX_EMAIL_RESPONSE_BYTES = 64 * 1024

let customMagicLinkTransport = null

export function setMagicLinkEmailTransport(fn) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('setMagicLinkEmailTransport is not allowed in production')
  }
  if (typeof fn !== 'function') {
    throw new TypeError('transport must be a function')
  }
  customMagicLinkTransport = fn
}

export function resetMagicLinkEmailTransport() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('resetMagicLinkEmailTransport is not allowed in production')
  }
  customMagicLinkTransport = null
}

function resolveMagicLinkResendApiKey(env = process.env) {
  const authKey = typeof env?.AUTH_RESEND_API_KEY === 'string' ? env.AUTH_RESEND_API_KEY.trim() : ''
  if (authKey.length > 0) return authKey
  return typeof env?.RESEND_API_KEY === 'string' ? env.RESEND_API_KEY.trim() : ''
}

export function isMagicLinkEmailConfigured(env = process.env) {
  if (customMagicLinkTransport) return true
  return resolveMagicLinkResendApiKey(env).length > 0
}

function escapeEmailHtml(str) {
  if (str == null) return ''
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

async function readBoundedText(res, maxBytes = MAX_EMAIL_RESPONSE_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('Email provider response exceeded size limit')
    }
    return text
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch {}
        throw new Error('Email provider response exceeded size limit')
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function sendMagicLinkEmail({ to, magicUrl, expiresMinutes = 15, env = process.env }) {
  if (typeof to !== 'string' || to.trim().length === 0) {
    return { ok: false, configured: true, status: 400, error: 'Recipient email is required' }
  }
  if (typeof magicUrl !== 'string' || !/^https?:\/\//.test(magicUrl)) {
    return { ok: false, configured: true, status: 500, error: 'Invalid magic link URL' }
  }

  const from = (typeof env?.NOTIFY_FROM === 'string' && env.NOTIFY_FROM.trim().length > 0)
    ? env.NOTIFY_FROM.trim()
    : '402index <notifications@402index.io>'
  const subject = 'Sign in to 402index Developer Console'
  const safeUrl = escapeEmailHtml(magicUrl)
  const html = `<!doctype html>
<html lang="en">
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0f1117;color:#e8ebf0;padding:24px;">
  <div style="max-width:520px;margin:0 auto;background:#181a20;border:1px solid #2a2d37;border-radius:8px;padding:24px;">
    <h2 style="margin:0 0 12px;color:#e8ebf0;">Sign in to 402index</h2>
    <p style="color:#c9cdd6;line-height:1.6;">Click the button below to sign in to the 402index Developer Console. This link is single-use and expires in ${Number(expiresMinutes)} minutes.</p>
    <p style="margin:24px 0;">
      <a href="${safeUrl}" style="display:inline-block;background:#7c8aff;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600;">Continue to 402index Console</a>
    </p>
    <p style="color:#6b7080;font-size:12px;word-break:break-all;">Or copy and paste this URL into your browser:<br>${safeUrl}</p>
    <p style="color:#6b7080;font-size:12px;margin-top:16px;">If you did not request this email, you can safely ignore it.</p>
  </div>
</body>
</html>`
  const text = `Sign in to 402index Developer Console\n\nOpen this single-use link (expires in ${Number(expiresMinutes)} minutes):\n${magicUrl}\n\nIf you did not request this email, you can safely ignore it.\n`

  if (customMagicLinkTransport) {
    try {
      const result = await customMagicLinkTransport({ to: to.trim(), from, subject, magicUrl, html, text, expiresMinutes })
      if (result && result.ok === false) {
        return { ok: false, configured: true, status: 502, error: 'Failed to send sign-in email' }
      }
      return { ok: true, configured: true, id: result?.id || null }
    } catch {
      return { ok: false, configured: true, status: 502, error: 'Failed to send sign-in email' }
    }
  }

  const apiKey = resolveMagicLinkResendApiKey(env)
  if (!apiKey) {
    return { ok: false, configured: false, status: 503, error: 'Email sign-in is not configured' }
  }

  try {
    const res = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        from,
        to: to.trim(),
        subject,
        html,
        text,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(DEFAULT_EMAIL_TIMEOUT_MS),
    })

    const bodyText = await readBoundedText(res)
    if (!res.ok) {
      const safeErr = redactSecrets(bodyText || `HTTP ${res.status}`, apiKey)
      console.error(`[console-email] Resend API error ${res.status}: ${safeErr}`)
      return { ok: false, configured: true, status: 502, error: 'Failed to send sign-in email' }
    }
    let parsed = null
    try { parsed = JSON.parse(bodyText) } catch {}
    return { ok: true, configured: true, id: parsed?.id || null }
  } catch (err) {
    const safeErr = redactSecrets(err, apiKey)
    console.error(`[console-email] Resend delivery failed: ${safeErr}`)
    return { ok: false, configured: true, status: 502, error: 'Failed to send sign-in email' }
  }
}
