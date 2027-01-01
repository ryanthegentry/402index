import { styles } from './styles.js'

export function escConsoleHtml(str) {
  if (str == null) return ''
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatMicrosUsd(micros) {
  const n = Number(micros)
  if (!Number.isFinite(n)) return '$0.00'
  const usd = n / 1_000_000
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}

function formatUsd(val) {
  if (val == null) return '—'
  const n = Number(val)
  if (!Number.isFinite(n)) return '—'
  if (n > 0 && n < 0.01) return `$${n.toFixed(4)}`
  return `$${n.toFixed(2)}`
}

const CONSOLE_EXTRA_CSS = `
  .console-wrap { max-width: 1080px; margin: 0 auto; padding: 32px 20px 64px; }
  .console-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; margin-bottom: 24px; padding-bottom: 16px; border-bottom: 1px solid var(--border); }
  .console-head h1 { font-size: 24px; color: var(--text-bright); margin-bottom: 4px; }
  .console-sub { color: var(--text-muted); font-size: 13px; }
  .console-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 20px; margin-bottom: 24px; }
  .console-card { background: var(--bg-surface); border: 1px solid var(--border); border-radius: 8px; padding: 20px; margin-bottom: 20px; }
  .console-card h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); margin-bottom: 14px; }
  .console-card h3 { font-size: 15px; color: var(--text-bright); margin-bottom: 10px; }
  .console-kv { display: flex; justify-content: space-between; gap: 12px; padding: 6px 0; border-bottom: 1px solid var(--border); font-size: 13px; }
  .console-kv:last-child { border-bottom: none; }
  .console-kv-label { color: var(--text-muted); }
  .console-kv-val { color: var(--text-bright); font-family: var(--mono); word-break: break-all; text-align: right; }
  .console-alert { border-radius: 6px; padding: 12px 16px; margin-bottom: 20px; font-size: 13px; border: 1px solid var(--border); }
  .console-alert-error { background: rgba(248, 113, 113, 0.12); border-color: rgba(248, 113, 113, 0.4); color: #fecaca; }
  .console-alert-notice { background: rgba(52, 211, 153, 0.12); border-color: rgba(52, 211, 153, 0.4); color: #a7f3d0; }
  .console-alert-token { background: rgba(251, 191, 36, 0.12); border-color: rgba(251, 191, 36, 0.5); color: #fde68a; }
  .console-token-box { background: var(--bg); border: 1px solid var(--border); border-radius: 4px; padding: 12px; font-family: var(--mono); font-size: 12px; color: var(--text-bright); word-break: break-all; white-space: pre-wrap; margin-top: 10px; }
  .console-form { display: flex; flex-direction: column; gap: 12px; }
  .console-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
  .console-field { display: flex; flex-direction: column; gap: 4px; }
  .console-field label { font-size: 12px; color: var(--text-muted); }
  .console-field input, .console-field textarea, .console-field select { background: var(--bg); border: 1px solid var(--border); color: var(--text-bright); padding: 8px 10px; border-radius: 4px; font-size: 13px; font-family: var(--mono); width: 100%; }
  .console-field input:focus, .console-field textarea:focus, .console-field select:focus { outline: none; border-color: var(--accent); }
  .console-btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; background: var(--accent); color: #ffffff; border: none; border-radius: 5px; padding: 9px 16px; font-size: 13px; font-weight: 600; cursor: pointer; text-decoration: none; }
  .console-btn:hover { opacity: 0.92; text-decoration: none; }
  .console-btn-secondary { background: var(--bg); color: var(--text-bright); border: 1px solid var(--border); }
  .console-btn-secondary:hover { border-color: var(--accent); }
  .console-btn-danger { background: rgba(248, 113, 113, 0.16); color: #fca5a5; border: 1px solid rgba(248, 113, 113, 0.45); padding: 5px 10px; font-size: 12px; }
  .console-btn-github { background: #24292f; color: #ffffff; border: 1px solid #444c56; width: 100%; }
  .console-btn-github:hover { background: #2f363d; }
  .console-table { width: 100%; border-collapse: collapse; font-size: 12px; font-family: var(--mono); }
  .console-table th { text-align: left; padding: 8px; border-bottom: 1px solid var(--border); color: var(--text-muted); font-size: 11px; text-transform: uppercase; }
  .console-table td { padding: 8px; border-bottom: 1px solid var(--border); vertical-align: middle; color: var(--text); }
  .console-pill { display: inline-block; padding: 2px 7px; border-radius: 3px; font-size: 11px; font-weight: 600; }
  .console-pill-ok { background: rgba(52, 211, 153, 0.15); color: var(--green); }
  .console-pill-revoked { background: rgba(248, 113, 113, 0.15); color: var(--red); }
  .console-pill-pending { background: rgba(251, 191, 36, 0.15); color: var(--yellow); }
  .console-divider { display: flex; align-items: center; gap: 12px; color: var(--text-muted); font-size: 12px; margin: 18px 0; }
  .console-divider::before, .console-divider::after { content: ''; flex: 1; height: 1px; background: var(--border); }
  .console-login-box { max-width: 460px; margin: 40px auto; }
  .console-code-display { font-family: var(--mono); font-size: 28px; font-weight: 700; letter-spacing: 0.14em; color: var(--text-bright); background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 14px 20px; text-align: center; margin: 16px 0; }
  .console-actions-row { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; margin-top: 12px; }
`

function consoleShell(title, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <meta name="referrer" content="no-referrer">
  <title>${escConsoleHtml(title)} — 402 Index</title>
  <style>${styles}${CONSOLE_EXTRA_CSS}</style>
</head>
<body>
  <header>
    <div class="container">
      <a href="/" class="logo"><span>402</span>index</a>
      <nav>
        <a href="/">Overview</a>
        <a href="/directory">Directory</a>
        <a href="/api-docs">API</a>
        <a href="/console">Console</a>
      </nav>
    </div>
  </header>
  <main>
    <div class="console-wrap">
      ${bodyHtml}
    </div>
  </main>
  <footer>
    <div class="container">
      <span>402 Index Developer Console</span>
      <span><a href="/api-docs">API Docs</a> · <a href="/directory">Directory</a></span>
    </div>
  </footer>
</body>
</html>`
}

export function consoleUnavailablePage({ title = 'Console Unavailable', message = 'Developer console is not configured on this server.' } = {}) {
  return consoleShell(
    title,
    `<div class="console-login-box">
      <div class="console-card">
        <h1>${escConsoleHtml(title)}</h1>
        <p class="console-sub" style="margin-top:8px;">${escConsoleHtml(message)}</p>
        <p style="margin-top:16px;"><a href="/">Return to 402index</a></p>
      </div>
    </div>`
  )
}

export function consoleLoginPage({ githubEnabled = false, error = null, notice = null, next = null, csrfToken = '' } = {}) {
  const nextQuery = next && next !== '/console' ? `?next=${encodeURIComponent(next)}` : ''
  const githubHref = `/console/auth/github${nextQuery}`
  const errorBlock = error
    ? `<div class="console-alert console-alert-error">${escConsoleHtml(error)}</div>`
    : ''
  const noticeBlock = notice
    ? `<div class="console-alert console-alert-notice">${escConsoleHtml(notice)}</div>`
    : ''

  const githubBlock = githubEnabled
    ? `<a href="${escConsoleHtml(githubHref)}" class="console-btn console-btn-github">Claim $1.00 Free Trial with GitHub</a>
       <p class="console-sub" style="margin-top:8px;">Ephemeral eligibility check only (<code>read:user</code> scope, no email). GitHub identity is never stored — issues a one-time <code>402a_</code> account token and API key.</p>`
    : `<p class="console-sub">GitHub free-trial verification is currently unavailable.</p>`

  return consoleShell(
    'Developer Console Sign In',
    `<div class="console-login-box">
      <div class="console-card">
        <h1 style="font-size:22px;color:var(--text-bright);margin-bottom:6px;">402index Developer Console</h1>
        <p class="console-sub" style="margin-bottom:20px;">Zero-PII account access. Paste your <code>402a_</code> account token, create an anonymous account, or claim a one-time $1.00 GitHub trial.</p>
        ${errorBlock}
        ${noticeBlock}
        <form method="POST" action="/console/auth/token" class="console-form">
          <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
          ${next && next !== '/console' ? `<input type="hidden" name="next" value="${escConsoleHtml(next)}">` : ''}
          <div class="console-field">
            <label for="account-token">Account Token (<code>402a_...</code>)</label>
            <input id="account-token" type="password" name="account_token" placeholder="402a_..." required autocomplete="off" spellcheck="false">
          </div>
          <button type="submit" class="console-btn">Sign in with Account Token</button>
        </form>
        <div class="console-divider">or create a new account</div>
        <form method="POST" action="/console/accounts/create" class="console-form">
          <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
          <button type="submit" class="console-btn console-btn-secondary">Create Anonymous Account</button>
        </form>
        <div class="console-alert console-alert-token" style="margin-top:12px;margin-bottom:0;">
          <strong>Save your <code>402a_</code> token:</strong> No email or personal data is collected. Lost unpaid <code>402a_</code> account tokens are non-recoverable.
        </div>
        <div class="console-divider">or start with a $1.00 free trial</div>
        ${githubBlock}
        <div class="console-divider">or redeem $5.00 closed-beta credit</div>
        <form method="POST" action="/console/beta/redeem" class="console-form">
          <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
          <div class="console-field">
            <label for="beta-invite-code">Closed-Beta Invite Code (<code>beta_...</code>)</label>
            <input id="beta-invite-code" type="text" name="code" placeholder="beta_..." required autocomplete="off" spellcheck="false">
          </div>
          <button type="submit" class="console-btn console-btn-secondary">Redeem $5 Invite Code</button>
        </form>
        <div class="console-divider">or claim $5.00 verified-provider credit</div>
        <form method="POST" action="/console/beta/claim-provider-credit" class="console-form">
          <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
          <div class="console-field">
            <label for="beta-provider-domain">Verified Domain</label>
            <input id="beta-provider-domain" type="text" name="domain" placeholder="api.example.com" required autocomplete="off" spellcheck="false">
          </div>
          <div class="console-field">
            <label for="beta-provider-token">Domain Verification Token</label>
            <input id="beta-provider-token" type="password" name="verification_token" placeholder="Verification token" required autocomplete="off" spellcheck="false">
          </div>
          <button type="submit" class="console-btn console-btn-secondary">Claim $5 Provider Credit</button>
        </form>
      </div>
    </div>`
  )
}

function formatIsoTimestamp(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  try {
    return new Date(n).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')
  } catch {
    return ''
  }
}

function renderTrialAndBillingBlock({ trial, billing, liveBillingEnabled, csrfToken }) {
  const parts = []
  const isTrialGranted = trial?.granted === true
  const grantMethod = trial?.grant_method || null

  if (isTrialGranted) {
    const isBetaGrant = grantMethod === 'beta_invite' || grantMethod === 'provider_domain'
    if (isBetaGrant) {
      const methodSuffix = grantMethod ? ` via ${escConsoleHtml(grantMethod)}` : ''
      const maxCallText = trial?.max_price_micros ? formatMicrosUsd(trial.max_price_micros) : '$0.25'
      const excludedSuffix = trial?.excluded_host
        ? ` · excluded host: <code>${escConsoleHtml(trial.excluded_host)}</code>`
        : ''
      parts.push(
        `<div style="margin-top:12px;">
          <span class="console-pill console-pill-ok">Closed-Beta Credit Active</span>
          <span class="console-sub" style="margin-left:6px;">$5.00 closed-beta grant (up to ${escConsoleHtml(maxCallText)}/call${methodSuffix}${excludedSuffix}).</span>
        </div>`
      )
    } else {
      const methodSuffix = grantMethod ? ` via ${escConsoleHtml(grantMethod)}` : ''
      parts.push(
        `<div style="margin-top:12px;">
          <span class="console-pill console-pill-ok">Free Trial Active</span>
          <span class="console-sub" style="margin-left:6px;">$1.00 split grant ($0.25 Paid Trial + $0.75 Zero-COGS Trial${methodSuffix}).</span>
        </div>`
      )
    }
  } else {
    parts.push(
      `<div style="margin-top:12px;">
        <p class="console-sub" style="margin-top:6px;">No free trial grant on this account. Eligible GitHub users (30+ days old with public activity) can claim a one-time $1.00 split trial from the sign-in page.</p>
      </div>`
    )
  }

  if (trial?.daily_cogs_cap_reached === true) {
    parts.push(
      `<div class="console-alert console-alert-token" style="margin-top:12px;margin-bottom:0;">
        Daily paid-trial COGS limit reached for the current UTC day. Paid-trial calls resume at 00:00 UTC; Track 1 Zero-COGS wrappers and paid balances continue normally.
      </div>`
    )
  }

  const zapriteEnabled = billing?.zaprite_topup_enabled === true
  const zapritePacks = Array.isArray(billing?.zaprite_credit_packs) ? billing.zaprite_credit_packs : []

  if (zapriteEnabled) {
    const remainingDailyMicros = billing?.remaining_daily_cap_micros ?? 2_000_000_000
    const packForms = zapritePacks.map((pack) => {
      const label = pack?.priceUsd != null ? `Top Up $${pack.priceUsd}` : escConsoleHtml(pack?.name || pack?.id || 'Top Up')
      return `<form method="POST" action="/console/billing/zaprite/checkout" style="display:inline;">
            <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
            <input type="hidden" name="pack_id" value="${escConsoleHtml(pack.id)}">
            <button type="submit" class="console-btn">${escConsoleHtml(label)}</button>
          </form>`
    }).join('\n          ')

    parts.push(
      `<div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border);">
        <h3>Bitcoin / Lightning / Stablecoin Top-Up (Zero-PII via Zaprite)</h3>
        <p class="console-sub">Fund your closed-loop prepaid USD API balance with zero personal data. Capped at $2,000/day and $2,000 stored balance.</p>
        <div class="console-kv" style="margin-top:8px;">
          <span class="console-kv-label">Remaining 24h Closed-Loop Cap ($2,000/day)</span>
          <span class="console-kv-val">${escConsoleHtml(formatMicrosUsd(remainingDailyMicros))}</span>
        </div>
        <div class="console-actions-row">
          ${packForms}
        </div>
      </div>`
    )
  }

  if (!liveBillingEnabled && !zapriteEnabled) {
    parts.push(
      `<div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border);">
        <p class="console-sub">Self-serve USD credit top-ups and plans are currently closed on this deployment.</p>
      </div>`
    )
  } else if (liveBillingEnabled) {
    const sub = billing?.subscription || null
    const remainingDailyMicros = billing?.remaining_daily_cap_micros ?? 2_000_000_000
    const subSummary = sub
      ? `<div class="console-kv" style="margin-top:8px;">
          <span class="console-kv-label">Subscription</span>
          <span class="console-kv-val">${escConsoleHtml(sub.plan_id)} (${escConsoleHtml(sub.status)})${sub.current_period_end_ms ? ` · renews ${escConsoleHtml(formatIsoTimestamp(sub.current_period_end_ms))}` : ''}</span>
        </div>`
      : `<div class="console-kv" style="margin-top:8px;">
          <span class="console-kv-label">Subscription</span>
          <span class="console-kv-val">None (Pay-as-you-go credit packs)</span>
        </div>`

    parts.push(
      `<div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border);">
        <p class="console-sub" style="margin-bottom:8px;">Live USD billing is enabled for this deployment.</p>
        ${subSummary}
        <div class="console-kv">
          <span class="console-kv-label">Remaining 24h Closed-Loop Cap ($2,000/day)</span>
          <span class="console-kv-val">${escConsoleHtml(formatMicrosUsd(remainingDailyMicros))}</span>
        </div>

        <h3 style="margin-top:14px;">Monthly Plans (with metered overages)</h3>
        <div class="console-actions-row">
          <form method="POST" action="/console/billing/checkout" style="display:inline;">
            <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
            <input type="hidden" name="kind" value="plan">
            <input type="hidden" name="item_id" value="starter">
            <button type="submit" class="console-btn">Starter $25/mo</button>
          </form>
          <form method="POST" action="/console/billing/checkout" style="display:inline;">
            <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
            <input type="hidden" name="kind" value="plan">
            <input type="hidden" name="item_id" value="builder">
            <button type="submit" class="console-btn">Builder $100/mo</button>
          </form>
          <form method="POST" action="/console/billing/checkout" style="display:inline;">
            <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
            <input type="hidden" name="kind" value="plan">
            <input type="hidden" name="item_id" value="scale">
            <button type="submit" class="console-btn">Scale $500/mo</button>
          </form>
        </div>

        <h3 style="margin-top:14px;">Closed-Loop Prepaid USD Credit Packs</h3>
        <p class="console-sub">Prepaid API credits are closed-loop, non-withdrawable, non-transferable, and capped at $2,000/day and $2,000 stored balance.</p>
        <div class="console-actions-row">
          <form method="POST" action="/console/billing/checkout" style="display:inline;">
            <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
            <input type="hidden" name="kind" value="credit_pack">
            <input type="hidden" name="item_id" value="pack_10">
            <button type="submit" class="console-btn console-btn-secondary">Buy $10 Pack</button>
          </form>
          <form method="POST" action="/console/billing/checkout" style="display:inline;">
            <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
            <input type="hidden" name="kind" value="credit_pack">
            <input type="hidden" name="item_id" value="pack_25">
            <button type="submit" class="console-btn console-btn-secondary">Buy $25 Pack</button>
          </form>
          <form method="POST" action="/console/billing/checkout" style="display:inline;">
            <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
            <input type="hidden" name="kind" value="credit_pack">
            <input type="hidden" name="item_id" value="pack_100">
            <button type="submit" class="console-btn console-btn-secondary">Buy $100 Pack</button>
          </form>
        </div>

        <div class="console-actions-row" style="margin-top:14px;">
          <form method="POST" action="/console/billing/portal" style="display:inline;">
            <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
            <button type="submit" class="console-btn console-btn-secondary">Manage Billing</button>
          </form>
        </div>
      </div>`
    )
  }

  return parts.join('\n')
}

export function consoleDashboardPage({
  account,
  balance,
  trial = null,
  billing = null,
  liveBillingEnabled = false,
  keys = [],
  history = [],
  csrfToken,
  createdAccountToken = null,
  mintedToken = null,
  mintedVkId = null,
  rotatedFromVkId = null,
  attenuatedToken = null,
  nextLink = null,
  notice = null,
  error = null,
}) {
  const frozenBlock = account?.frozen_at_ms != null
    ? `<div class="console-alert console-alert-error">
        <strong>Account Frozen</strong> — Billing and API access are suspended${account.frozen_reason ? `: ${escConsoleHtml(account.frozen_reason)}` : '.'}
      </div>`
    : ''
  const errorBlock = error
    ? `<div class="console-alert console-alert-error">${escConsoleHtml(error)}</div>`
    : ''
  const noticeBlock = notice
    ? `<div class="console-alert console-alert-notice">${escConsoleHtml(notice)}</div>`
    : ''

  const revealBlocks = []
  if (createdAccountToken) {
    revealBlocks.push(
      `<div class="console-alert console-alert-token">
        <strong>Your Account Token (<code>402a_</code>) — Shown Once</strong>
        <p style="margin-top:4px;">Save this account token now. It is stored only as a one-way SHA-256 hash and will never be shown again. Lost unpaid <code>402a_</code> tokens are non-recoverable.</p>
        <pre class="console-token-box">${escConsoleHtml(createdAccountToken)}</pre>
      </div>`
    )
  }
  if (mintedToken) {
    const keyHeading = rotatedFromVkId
      ? `API Key Rotated (${escConsoleHtml(rotatedFromVkId)} &rarr; ${escConsoleHtml(mintedVkId || '')}) — Shown Once`
      : `New API Key Created (${escConsoleHtml(mintedVkId || '')}) — Shown Once`
    revealBlocks.push(
      `<div class="console-alert console-alert-token">
        <strong>${keyHeading}</strong>
        <p style="margin-top:4px;">Copy this delegated token now. It is never stored in recoverable form and will not be shown again.</p>
        <pre class="console-token-box">${escConsoleHtml(mintedToken)}</pre>
      </div>`
    )
  }
  if (attenuatedToken) {
    revealBlocks.push(
      `<div class="console-alert console-alert-token">
        <strong>Attenuated API Key Created — Shown Once</strong>
        <p style="margin-top:4px;">Copy this narrowed token now. It shares its parent verification key for revocation and enforces stricter caveats.</p>
        <pre class="console-token-box">${escConsoleHtml(attenuatedToken)}</pre>
      </div>`
    )
  }
  if (nextLink) {
    revealBlocks.push(
      `<div class="console-alert console-alert-notice">
        After saving your credentials above, <a href="${escConsoleHtml(nextLink)}">continue to your requested page</a>.
      </div>`
    )
  }
  const tokenRevealBlock = revealBlocks.join('\n')

  const keysRows = keys.length === 0
    ? `<tr><td colspan="7" style="color:var(--text-muted);">No API keys yet. Mint one below to authenticate your MCP client or agent.</td></tr>`
    : keys.map((k) => {
        const statusHtml = k.revoked_at
          ? `<span class="console-pill console-pill-revoked">Revoked</span>`
          : `<span class="console-pill console-pill-ok">Active</span>`
        const limitsParts = []
        if (k.max_usd_per_run != null) limitsParts.push(`run<=${formatUsd(k.max_usd_per_run)}`)
        if (k.max_usd_daily != null) limitsParts.push(`day<=${formatUsd(k.max_usd_daily)}`)
        if (k.expires_at) limitsParts.push(`exp=${k.expires_at}`)
        const scopeParts = []
        if (Array.isArray(k.allowed_capabilities) && k.allowed_capabilities.length > 0) {
          scopeParts.push(`caps:${k.allowed_capabilities.join(',')}`)
        }
        if (Array.isArray(k.allowed_tiers) && k.allowed_tiers.length > 0) {
          scopeParts.push(`tiers:${k.allowed_tiers.join(',')}`)
        }
        const privacyLabel = k.privacy_tier || 'Unrestricted'
        const actionCell = k.revoked_at
          ? `<span style="color:var(--text-muted);">—</span>`
          : `<form method="POST" action="/console/keys/rotate" style="display:inline;margin-right:6px;">
              <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
              <input type="hidden" name="vk_id" value="${escConsoleHtml(k.vk_id)}">
              <button type="submit" class="console-btn console-btn-secondary" style="padding:5px 10px;font-size:12px;">Rotate</button>
            </form>
            <form method="POST" action="/console/keys/revoke" style="display:inline;">
              <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
              <input type="hidden" name="vk_id" value="${escConsoleHtml(k.vk_id)}">
              <button type="submit" class="console-btn console-btn-danger">Revoke</button>
            </form>`
        return `<tr>
          <td>${escConsoleHtml(k.vk_id)}</td>
          <td>${statusHtml}</td>
          <td>${escConsoleHtml(privacyLabel)}</td>
          <td>${escConsoleHtml(limitsParts.length > 0 ? limitsParts.join(' · ') : 'Unbounded')}</td>
          <td>${escConsoleHtml(scopeParts.length > 0 ? scopeParts.join(' · ') : 'All')}</td>
          <td>${escConsoleHtml(k.created_at || '')}</td>
          <td>${actionCell}</td>
        </tr>`
      }).join('\n')

  const historyRows = history.length === 0
    ? `<tr><td colspan="7" style="color:var(--text-muted);">No router calls recorded for this account yet.</td></tr>`
    : history.map((h) => {
        const deliveryLabel = h.delivered === 1
          ? `<span class="console-pill console-pill-ok">Delivered</span>`
          : h.delivered === 0
            ? `<span class="console-pill console-pill-revoked">Failed</span>`
            : `<span class="console-pill console-pill-pending">In flight</span>`
        const receiptCell = h.receipt_seq != null
          ? `#${escConsoleHtml(h.receipt_seq)}`
          : '—'
        return `<tr>
          <td>${escConsoleHtml(h.ledger_id)}</td>
          <td>${escConsoleHtml(h.service_id || h.upstream || '—')}</td>
          <td>${escConsoleHtml(h.rail || '—')}</td>
          <td>${escConsoleHtml(formatUsd(h.charged_usd))}</td>
          <td>${deliveryLabel}</td>
          <td>${receiptCell}</td>
          <td>${escConsoleHtml(h.resolved_at || h.created_at || '')}</td>
        </tr>`
      }).join('\n')

  return consoleShell(
    'Developer Console',
    `<div class="console-head">
      <div>
        <h1>Developer Console</h1>
        <p class="console-sub">Account <strong>${escConsoleHtml(account.account_id)}</strong></p>
      </div>
      <div class="console-actions-row" style="margin-top:0;">
        <a href="/console/device" class="console-btn console-btn-secondary">Approve CLI Device</a>
        <form method="POST" action="/console/logout" style="display:inline;">
          <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
          <button type="submit" class="console-btn console-btn-secondary">Sign Out</button>
        </form>
      </div>
    </div>

    ${frozenBlock}
    ${errorBlock}
    ${noticeBlock}
    ${tokenRevealBlock}

    <div class="console-grid">
      <section class="console-card">
        <h2>Account</h2>
        <div class="console-kv">
          <span class="console-kv-label">Account ID</span>
          <span class="console-kv-val">${escConsoleHtml(account.account_id)}</span>
        </div>
        <div class="console-kv">
          <span class="console-kv-label">Privacy Model</span>
          <span class="console-kv-val">Zero-PII (token-only)</span>
        </div>
        ${trial?.excluded_host ? `<div class="console-kv">
          <span class="console-kv-label">Excluded Host</span>
          <span class="console-kv-val">${escConsoleHtml(trial.excluded_host)}</span>
        </div>` : ''}
        <p class="console-sub" style="margin-top:12px;">Keep your <code>402a_</code> account token saved safely. Lost unpaid <code>402a_</code> tokens are non-recoverable.</p>
      </section>

      <section class="console-card">
        <h2>Reseller Balance &amp; Billing</h2>
        <div class="console-kv">
          <span class="console-kv-label">Total Available</span>
          <span class="console-kv-val">${escConsoleHtml(formatMicrosUsd(balance?.total_micros ?? 0))}</span>
        </div>
        <div class="console-kv">
          <span class="console-kv-label">Paid Balance</span>
          <span class="console-kv-val">${escConsoleHtml(formatMicrosUsd(balance?.paid_micros ?? 0))}</span>
        </div>
        <div class="console-kv">
          <span class="console-kv-label">Closed-Beta Credit (&le; $0.25/call)</span>
          <span class="console-kv-val">${escConsoleHtml(formatMicrosUsd(balance?.beta_paid_micros ?? 0))}</span>
        </div>
        <div class="console-kv">
          <span class="console-kv-label">Paid Trial (curated non-LLM &le; $0.05/call)</span>
          <span class="console-kv-val">${escConsoleHtml(formatMicrosUsd(balance?.trial_paid_micros ?? 0))}</span>
        </div>
        <div class="console-kv">
          <span class="console-kv-label">Zero-COGS Trial (Track 1 public wrappers)</span>
          <span class="console-kv-val">${escConsoleHtml(formatMicrosUsd(balance?.trial_zero_cogs_micros ?? 0))}</span>
        </div>
        ${renderTrialAndBillingBlock({ trial, billing, liveBillingEnabled, csrfToken })}
      </section>
    </div>

    <section class="console-card">
      <h2>API Keys</h2>
      <div class="table-wrap">
        <table class="console-table">
          <thead>
            <tr>
              <th>Key ID</th>
              <th>Status</th>
              <th>Privacy</th>
              <th>Limits</th>
              <th>Scope</th>
              <th>Created</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            ${keysRows}
          </tbody>
        </table>
      </div>
    </section>

    <div class="console-grid">
      <section class="console-card">
        <h2>Mint New API Key</h2>
        <form method="POST" action="/console/keys/mint" class="console-form">
          <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
          <div class="console-form-grid">
            <div class="console-field">
              <label for="mint-per-run">Max USD / Run (optional)</label>
              <input id="mint-per-run" type="text" name="max_usd_per_run" placeholder="1.00">
            </div>
            <div class="console-field">
              <label for="mint-daily">Max USD / Day (optional)</label>
              <input id="mint-daily" type="text" name="max_usd_daily" placeholder="10.00">
            </div>
          </div>
          <div class="console-field">
            <label for="mint-expires">Expires At ISO-8601 (optional)</label>
            <input id="mint-expires" type="text" name="expires_at" placeholder="2027-01-01T00:00:00Z">
          </div>
          <div class="console-field">
            <label for="mint-caps">Allowed Capabilities (comma-separated, blank = all)</label>
            <input id="mint-caps" type="text" name="allowed_capabilities" placeholder="weather-forecast, finance-pricing">
          </div>
          <div class="console-field">
            <label for="mint-tiers">Allowed Tiers (comma-separated, blank = all)</label>
            <input id="mint-tiers" type="text" name="allowed_tiers" placeholder="tier1_curated">
          </div>
          <div class="console-field">
            <label for="mint-privacy-tier">Privacy Tier Ceiling</label>
            <select id="mint-privacy-tier" name="privacy_tier">
              <option value="green" selected>green (Zero-PII only)</option>
              <option value="yellow">yellow (green + yellow)</option>
              <option value="">Unrestricted</option>
            </select>
          </div>
          <div>
            <button type="submit" class="console-btn">Mint Delegated Key</button>
          </div>
        </form>
      </section>

      <section class="console-card">
        <h2>Attenuate Existing Key</h2>
        <form method="POST" action="/console/keys/attenuate" class="console-form">
          <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
          <div class="console-field">
            <label for="atten-token">Parent Token (&lt;vk&gt;.&lt;macaroon&gt;)</label>
            <textarea id="atten-token" name="token" rows="2" required placeholder="vk_..."></textarea>
          </div>
          <div class="console-form-grid">
            <div class="console-field">
              <label for="atten-per-run">Narrower Max USD / Run</label>
              <input id="atten-per-run" type="text" name="max_usd_per_run" placeholder="0.25">
            </div>
            <div class="console-field">
              <label for="atten-daily">Narrower Max USD / Day</label>
              <input id="atten-daily" type="text" name="max_usd_daily" placeholder="2.00">
            </div>
          </div>
          <div class="console-field">
            <label for="atten-expires">Earlier Expires At ISO-8601</label>
            <input id="atten-expires" type="text" name="expires_at" placeholder="2027-01-01T00:00:00Z">
          </div>
          <div class="console-field">
            <label for="atten-caps">Subset Capabilities (comma-separated)</label>
            <input id="atten-caps" type="text" name="allowed_capabilities" placeholder="weather-forecast">
          </div>
          <div class="console-field">
            <label for="atten-privacy-tier">Narrower Privacy Tier</label>
            <select id="atten-privacy-tier" name="privacy_tier">
              <option value="" selected>Unchanged</option>
              <option value="green">green (Zero-PII only)</option>
              <option value="yellow">yellow (green + yellow)</option>
            </select>
          </div>
          <div>
            <button type="submit" class="console-btn console-btn-secondary">Attenuate Key</button>
          </div>
        </form>
      </section>
    </div>

    <section class="console-card">
      <h2>Recent Calls &amp; Delivery Receipts</h2>
      <div class="table-wrap">
        <table class="console-table">
          <thead>
            <tr>
              <th>Ledger ID</th>
              <th>Service / Upstream</th>
              <th>Rail</th>
              <th>Charged</th>
              <th>Delivery</th>
              <th>Receipt</th>
              <th>Timestamp</th>
            </tr>
          </thead>
          <tbody>
            ${historyRows}
          </tbody>
        </table>
      </div>
    </section>`
  )
}

export function consoleDevicePage({
  account,
  userCode = '',
  device = null,
  csrfToken,
  notice = null,
  error = null,
}) {
  const errorBlock = error
    ? `<div class="console-alert console-alert-error">${escConsoleHtml(error)}</div>`
    : ''
  const noticeBlock = notice
    ? `<div class="console-alert console-alert-notice">${escConsoleHtml(notice)}</div>`
    : ''

  let bodySection = ''
  if (device && device.status === 'pending') {
    bodySection = `
      <div class="console-code-display">${escConsoleHtml(device.user_code)}</div>
      <p class="console-sub" style="margin-bottom:16px;">A CLI session is requesting a delegated API key for <strong>${escConsoleHtml(account.account_id)}</strong>. Optional limits below will be enforced on the minted key.</p>
      <form method="POST" action="/console/device/approve" class="console-form">
        <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
        <input type="hidden" name="user_code" value="${escConsoleHtml(device.user_code)}">
        <div class="console-form-grid">
          <div class="console-field">
            <label for="dev-per-run">Max USD / Run (optional)</label>
            <input id="dev-per-run" type="text" name="max_usd_per_run" placeholder="1.00">
          </div>
          <div class="console-field">
            <label for="dev-daily">Max USD / Day (optional)</label>
            <input id="dev-daily" type="text" name="max_usd_daily" placeholder="10.00">
          </div>
        </div>
        <div class="console-field">
          <label for="dev-caps">Allowed Capabilities (optional, blank = all)</label>
          <input id="dev-caps" type="text" name="allowed_capabilities" placeholder="">
        </div>
        <div class="console-field">
          <label for="dev-privacy-tier">Privacy Tier Ceiling</label>
          <select id="dev-privacy-tier" name="privacy_tier">
            <option value="green" selected>green (Zero-PII only)</option>
            <option value="yellow">yellow (green + yellow)</option>
            <option value="">Unrestricted</option>
          </select>
        </div>
        <div class="console-actions-row">
          <button type="submit" class="console-btn">Approve Device</button>
        </div>
      </form>
      <form method="POST" action="/console/device/deny" style="margin-top:12px;">
        <input type="hidden" name="csrf_token" value="${escConsoleHtml(csrfToken)}">
        <input type="hidden" name="user_code" value="${escConsoleHtml(device.user_code)}">
        <button type="submit" class="console-btn console-btn-danger">Deny Request</button>
      </form>`
  } else if (device) {
    bodySection = `
      <div class="console-code-display">${escConsoleHtml(device.user_code)}</div>
      <p class="console-sub">This device authorization code has status: <strong>${escConsoleHtml(device.status)}</strong>.</p>`
  } else {
    bodySection = `
      <form method="GET" action="/console/device" class="console-form">
        <div class="console-field">
          <label for="device-user-code">Enter the 8-character code displayed in your terminal</label>
          <input id="device-user-code" type="text" name="user_code" value="${escConsoleHtml(userCode)}" placeholder="ABCD-2345" required autocomplete="off">
        </div>
        <div>
          <button type="submit" class="console-btn">Look Up Code</button>
        </div>
      </form>`
  }

  return consoleShell(
    'Authorize CLI Device',
    `<div class="console-login-box">
      <div class="console-card">
        <h1 style="font-size:22px;color:var(--text-bright);margin-bottom:6px;">Authorize CLI Device</h1>
        <p class="console-sub" style="margin-bottom:16px;">Account <strong>${escConsoleHtml(account.account_id)}</strong></p>
        ${errorBlock}
        ${noticeBlock}
        ${bodySection}
        <p class="console-sub" style="margin-top:18px;"><a href="/console">&larr; Back to Console</a></p>
      </div>
    </div>`
  )
}
