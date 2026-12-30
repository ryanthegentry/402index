import { layout } from './layout.js'

export function adminPage() {
  return layout('Admin', `
    <div class="container">
      <div class="admin-content">
        <div id="auth-gate">
          <h1>402index Admin</h1>
          <p style="color:var(--text-muted);margin:12px 0 24px">Enter your admin secret to continue.</p>
          <form id="auth-form" style="display:flex;gap:12px;max-width:480px">
            <input type="password" id="secret-input" placeholder="Enter admin secret"
              style="flex:1;padding:10px 14px;background:var(--bg-surface);border:1px solid var(--border);border-radius:6px;color:var(--text-bright);font-size:14px;font-family:var(--sans)" />
            <button type="submit"
              style="padding:10px 20px;background:var(--accent);color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:14px;font-family:var(--sans)">Submit</button>
          </form>
          <p id="auth-error" style="color:var(--red);margin-top:12px;display:none"></p>
        </div>

        <div id="dashboard" style="display:none">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:24px">
            <h1>402index Admin</h1>
            <button id="logout-btn" style="padding:6px 14px;background:transparent;border:1px solid var(--border);border-radius:6px;color:var(--text-muted);cursor:pointer;font-size:13px;font-family:var(--sans)">Logout</button>
          </div>

          <div id="toast" style="display:none;position:fixed;top:20px;right:20px;padding:12px 20px;border-radius:6px;font-size:13px;z-index:100"></div>

          <!-- Tab bar -->
          <div class="tab-bar" role="tablist">
            <button class="tab active" data-tab="pending" role="tab">Pending <span id="pending-count" class="tab-count"></span></button>
            <button class="tab" data-tab="recent" role="tab">Recent</button>
            <button class="tab" data-tab="domains" role="tab">Domains</button>
            <button class="tab" data-tab="failed" role="tab">Failed <span id="failed-count" class="tab-count"></span></button>
            <button class="tab" data-tab="search" role="tab">Search</button>
            <button class="tab" data-tab="traffic" role="tab">Traffic</button>
            <button class="tab" data-tab="protocol-changes" role="tab">Protocol Changes <span id="pc-count" class="tab-count"></span></button>
            <button class="tab" data-tab="backups" role="tab">Backups</button>
            <button class="tab" data-tab="loss-ledger" role="tab">Loss-Ledger</button>
            <button class="tab" data-tab="kill-switch" role="tab">Kill-Switch</button>
            <button class="tab" data-tab="janitor" role="tab">Janitor</button>
          </div>

          <!-- Pending panel -->
          <div id="panel-pending" class="tab-panel">
            <div id="pending-list"></div>
          </div>

          <!-- Recent panel -->
          <div id="panel-recent" class="tab-panel" style="display:none">
            <div id="recent-list"></div>
          </div>

          <!-- Domains panel -->
          <div id="panel-domains" class="tab-panel" style="display:none">
            <div id="domains-content">
              <div class="empty-state">Loading domain data...</div>
            </div>
          </div>

          <!-- Failed registrations panel -->
          <div id="panel-failed" class="tab-panel" style="display:none">
            <div id="failed-content">
              <div class="empty-state">Loading failed registrations...</div>
            </div>
          </div>

          <!-- Search panel -->
          <div id="panel-search" class="tab-panel" style="display:none">
            <form id="search-form" style="display:flex;gap:10px;margin-bottom:20px">
              <input type="text" id="search-input" placeholder="Search by name, URL, provider, or category"
                style="flex:1;padding:10px 14px;background:var(--bg-surface);border:1px solid var(--border);border-radius:6px;color:var(--text-bright);font-size:14px;font-family:var(--sans)" />
              <button type="submit"
                style="padding:10px 20px;background:var(--accent);color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:14px;font-family:var(--sans)">Search</button>
            </form>
            <div id="search-results">
              <div class="empty-state" style="padding:40px 20px">Enter a term to search across all endpoints.</div>
            </div>
          </div>

          <!-- Traffic panel -->
          <div id="panel-traffic" class="tab-panel" style="display:none">
            <div id="traffic-content">
              <div class="empty-state">Loading traffic data...</div>
            </div>
          </div>

          <!-- Protocol Changes panel -->
          <div id="panel-protocol-changes" class="tab-panel" style="display:none">
            <div id="pc-content">
              <div class="empty-state">Loading protocol changes...</div>
            </div>
          </div>

          <!-- Backups panel -->
          <div id="panel-backups" class="tab-panel" style="display:none">
            <div id="backups-content">
              <div class="empty-state">Loading backup status...</div>
            </div>
          </div>

          <!-- Loss-Ledger panel -->
          <div id="panel-loss-ledger" class="tab-panel" style="display:none">
            <div id="loss-ledger-content">
              <div class="empty-state">Loading loss ledger...</div>
            </div>
          </div>

          <!-- Kill-Switch panel -->
          <div id="panel-kill-switch" class="tab-panel" style="display:none">
            <div id="kill-switch-content">
              <div class="empty-state">Loading kill switches...</div>
            </div>
          </div>

          <!-- Janitor panel -->
          <div id="panel-janitor" class="tab-panel" style="display:none">
            <div id="janitor-content">
              <div class="empty-state">Loading janitor data...</div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <style>
      .admin-content { padding: 32px 0; }

      /* Tab bar */
      .tab-bar {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        border-bottom: 1px solid var(--border);
        margin-bottom: 24px;
      }
      .tab {
        padding: 8px 18px;
        background: transparent;
        border: none;
        border-bottom: 2px solid transparent;
        margin-bottom: -1px;
        color: var(--text-muted);
        font-size: 14px;
        font-family: var(--sans);
        font-weight: 500;
        cursor: pointer;
        transition: color 0.15s, border-color 0.15s;
      }
      .tab:hover { color: var(--text); }
      .tab.active { color: var(--accent); border-bottom-color: var(--accent); }
      .tab-count {
        display: inline-block;
        background: rgba(124,138,255,0.15);
        color: var(--accent);
        font-size: 11px;
        padding: 1px 6px;
        border-radius: 10px;
        margin-left: 4px;
        font-weight: 600;
      }

      /* Cards */
      .reg-card {
        background: var(--bg-surface);
        border: 1px solid var(--border);
        border-radius: 8px;
        padding: 20px;
        margin-bottom: 16px;
      }
      .reg-card-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 16px;
        margin-bottom: 12px;
      }
      .reg-card-title {
        font-size: 16px;
        font-weight: 600;
        color: var(--text-bright);
      }
      .reg-card-url {
        font-family: var(--mono);
        font-size: 12px;
        color: var(--accent);
        word-break: break-all;
      }
      .reg-card-meta {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
        gap: 8px 20px;
        font-size: 13px;
        color: var(--text-muted);
        margin-bottom: 16px;
      }
      .reg-card-meta strong { color: var(--text); }
      .reg-card-verify {
        display: flex;
        gap: 12px;
        flex-wrap: wrap;
        font-size: 12px;
        font-family: var(--mono);
        margin-bottom: 16px;
      }
      .verify-tag {
        padding: 3px 8px;
        border-radius: 4px;
        background: rgba(124,138,255,0.1);
        color: var(--accent);
      }
      .verify-tag.ok { background: rgba(52,211,153,0.1); color: var(--green); }
      .verify-tag.warn { background: rgba(251,191,36,0.1); color: var(--yellow); }
      .reg-card-actions { display: flex; gap: 10px; align-items: center; }
      .btn-approve, .btn-reject, .btn-delete {
        padding: 8px 18px;
        border: none;
        border-radius: 6px;
        cursor: pointer;
        font-size: 13px;
        font-family: var(--sans);
        font-weight: 500;
      }
      .btn-approve { background: var(--green); color: #0f1117; }
      .btn-approve:hover { opacity: 0.85; }
      .btn-reject { background: var(--red); color: #fff; }
      .btn-reject:hover { opacity: 0.85; }
      .btn-delete { background: transparent; border: 1px solid var(--red); color: var(--red); }
      .btn-delete:hover { background: var(--red); color: #fff; }
      .btn-approve:disabled, .btn-reject:disabled, .btn-delete:disabled { opacity: 0.4; cursor: not-allowed; }

      /* Status badge */
      .status-badge {
        display: inline-block;
        padding: 3px 10px;
        border-radius: 12px;
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        white-space: nowrap;
      }
      .status-badge.active { background: rgba(52,211,153,0.15); color: var(--green); }
      .status-badge.pending { background: rgba(251,191,36,0.15); color: var(--yellow); }
      .status-badge.rejected { background: rgba(255,90,90,0.12); color: var(--red); }
      .status-badge.unknown { background: rgba(124,138,255,0.1); color: var(--text-muted); }
      .status-badge.verified { background: rgba(52,211,153,0.15); color: var(--green); }
      .status-badge.expired { background: rgba(124,138,255,0.1); color: var(--text-muted); }
      .status-badge.revoked { background: rgba(255,90,90,0.12); color: var(--red); }

      .empty-state {
        text-align: center;
        padding: 60px 20px;
        color: var(--text-muted);
        font-size: 15px;
      }

      /* Traffic dashboard */
      .traffic-cards {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
        gap: 12px;
        margin-bottom: 24px;
      }
      .traffic-card {
        background: var(--bg-surface);
        border: 1px solid var(--border);
        border-radius: 8px;
        padding: 16px;
      }
      .traffic-card-value {
        font-size: 28px;
        font-weight: 700;
        color: var(--text-bright);
      }
      .traffic-card-label {
        font-size: 13px;
        color: var(--text-muted);
        margin-top: 4px;
      }
      .traffic-bars {
        display: flex;
        align-items: flex-end;
        gap: 2px;
        height: 120px;
        padding: 0;
      }
      .traffic-bar-col {
        flex: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        height: 100%;
        justify-content: flex-end;
      }
      .traffic-bar {
        width: 100%;
        background: var(--accent);
        border-radius: 2px 2px 0 0;
        min-height: 2px;
        position: relative;
      }
      .traffic-bar-mcp {
        position: absolute;
        bottom: 0;
        left: 0;
        right: 0;
        background: var(--green);
        border-radius: 0 0 0 0;
      }
      .traffic-bar-label {
        font-size: 9px;
        color: var(--text-muted);
        margin-top: 4px;
        white-space: nowrap;
      }
      .admin-table {
        width: 100%;
        border-collapse: collapse;
        font-size: 13px;
      }
      .admin-table th {
        text-align: left;
        padding: 8px 12px;
        border-bottom: 1px solid var(--border);
        color: var(--text-muted);
        font-weight: 500;
      }
      .admin-table td {
        padding: 8px 12px;
        border-bottom: 1px solid rgba(255,255,255,0.04);
        color: var(--text);
      }

      /* Operational tabs */
      .ops-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 12px;
        margin-bottom: 20px;
      }
      .ops-header h2 {
        margin: 0;
        font-size: 18px;
        color: var(--text-bright);
      }
      .ops-controls {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 10px;
      }
      .ops-select, .ops-input {
        padding: 7px 12px;
        background: var(--bg-surface);
        border: 1px solid var(--border);
        border-radius: 6px;
        color: var(--text-bright);
        font-size: 13px;
        font-family: var(--sans);
      }
      .btn-ops-refresh, .btn-backup-run, .btn-backup-verify,
      .btn-ks-global-toggle, .btn-ks-deactivate, .btn-ks-submit,
      .btn-janitor-approve, .btn-janitor-reject, .btn-janitor-rollback {
        padding: 7px 14px;
        border-radius: 6px;
        cursor: pointer;
        font-size: 13px;
        font-family: var(--sans);
        font-weight: 500;
        border: 1px solid transparent;
      }
      .btn-ops-refresh {
        background: transparent;
        border-color: var(--border);
        color: var(--text-muted);
      }
      .btn-ops-refresh:hover { color: var(--text-bright); border-color: var(--text-muted); }
      .btn-backup-run, .btn-janitor-approve {
        background: var(--green);
        color: #0f1117;
      }
      .btn-backup-verify, .btn-ks-submit {
        background: var(--accent);
        color: #fff;
      }
      .btn-ks-global-toggle.danger, .btn-janitor-reject {
        background: var(--red);
        color: #fff;
      }
      .btn-ks-global-toggle.safe {
        background: var(--green);
        color: #0f1117;
      }
      .btn-ks-deactivate, .btn-janitor-rollback {
        background: transparent;
        border-color: var(--yellow);
        color: var(--yellow);
        padding: 4px 10px;
        font-size: 12px;
      }
      .btn-ks-deactivate:hover, .btn-janitor-rollback:hover {
        background: var(--yellow);
        color: #0f1117;
      }
      .btn-janitor-approve, .btn-janitor-reject {
        padding: 4px 10px;
        font-size: 12px;
      }
      .btn-backup-run:disabled, .btn-backup-verify:disabled,
      .btn-ks-global-toggle:disabled, .btn-ks-deactivate:disabled,
      .btn-ks-submit:disabled, .btn-janitor-approve:disabled,
      .btn-janitor-reject:disabled, .btn-janitor-rollback:disabled,
      .btn-ops-refresh:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .ops-banner {
        background: var(--bg-surface);
        border: 1px solid var(--border);
        border-radius: 8px;
        padding: 14px 18px;
        margin-bottom: 20px;
        font-size: 13px;
        color: var(--text);
      }
      .ops-banner.error {
        border-color: var(--red);
        color: var(--red);
      }
      .ops-banner.warn {
        border-color: var(--yellow);
        color: var(--yellow);
      }
      .ops-banner.ok {
        border-color: var(--green);
      }
      .ops-section-title {
        margin: 24px 0 12px;
        font-size: 15px;
        color: var(--text-bright);
      }
      .ops-mono {
        font-family: var(--mono);
        font-size: 12px;
      }
    </style>

    <script>
    var API = '/api/v1'

    function getSecret() { return sessionStorage.getItem('admin_secret') }
    function setSecret(s) { sessionStorage.setItem('admin_secret', s) }
    function clearSecret() { sessionStorage.removeItem('admin_secret') }

    async function apiFetch(path, opts) {
      opts = opts || {}
      var secret = getSecret()
      var res = await fetch(API + path, Object.assign({}, opts, {
        headers: Object.assign({}, opts.headers || {}, { 'Authorization': 'Bearer ' + secret }),
      }))
      if (res.status === 401) {
        clearSecret()
        showAuth()
        return null
      }
      return res
    }

    function showAuth() {
      document.getElementById('auth-gate').style.display = ''
      document.getElementById('dashboard').style.display = 'none'
    }

    function showDashboard() {
      document.getElementById('auth-gate').style.display = 'none'
      document.getElementById('dashboard').style.display = ''
    }

    function logout() {
      clearSecret()
      window.location.reload()
    }

    function toast(msg, ok) {
      var el = document.getElementById('toast')
      el.textContent = msg
      el.style.display = ''
      el.style.background = ok ? 'var(--green)' : 'var(--red)'
      el.style.color = ok ? '#0f1117' : '#fff'
      setTimeout(function() { el.style.display = 'none' }, 2500)
    }

    function escHtml(s) {
      if (s === null || s === undefined) return ''
      return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
    }

    function safeHref(url) {
      if (!url) return '#'
      try {
        var p = new URL(url).protocol
        if (p === 'https:' || p === 'http:') return escHtml(url)
      } catch (e) { /* invalid URL */ }
      return '#'
    }

    // ─── Tab switching ──────────────────────────────────────────────────────

    var tabLoaded = { pending: false, recent: false, domains: false, failed: false, traffic: false, 'protocol-changes': false }

    function switchTab(name) {
      document.querySelectorAll('.tab').forEach(function(t) {
        t.classList.toggle('active', t.dataset.tab === name)
      })
      document.querySelectorAll('.tab-panel').forEach(function(p) {
        p.style.display = p.id === 'panel-' + name ? '' : 'none'
      })
      if (name === 'recent' && !tabLoaded.recent) {
        loadRecent()
        tabLoaded.recent = true
      }
      if (name === 'domains' && !tabLoaded.domains) {
        loadDomains()
        tabLoaded.domains = true
      }
      if (name === 'failed' && !tabLoaded.failed) {
        loadFailed()
        tabLoaded.failed = true
      }
      if (name === 'traffic' && !tabLoaded.traffic) {
        loadTraffic()
        tabLoaded.traffic = true
      }
      if (name === 'protocol-changes' && !tabLoaded['protocol-changes']) {
        loadProtocolChanges()
        tabLoaded['protocol-changes'] = true
      }
      if (name === 'backups') {
        loadBackups()
      }
      if (name === 'loss-ledger') {
        loadLossLedger()
      }
      if (name === 'kill-switch') {
        loadKillSwitch()
      }
      if (name === 'janitor') {
        loadJanitor()
      }
    }

    document.querySelectorAll('.tab').forEach(function(btn) {
      btn.addEventListener('click', function() { switchTab(btn.dataset.tab) })
    })

    // ─── Pending card renderer (approve/reject) ──────────────────────────────

    function renderPendingCard(s) {
      var price = '—'
      if (s.price_usd != null) price = '$' + Number(s.price_usd).toFixed(4)
      else if (s.price_sats != null) price = s.price_sats + ' sats'
      var date = s.registered_at ? new Date(s.registered_at + (s.registered_at.endsWith('Z') ? '' : 'Z')).toLocaleDateString() : '—'
      return '<div class="reg-card" id="card-' + escHtml(s.id) + '">'
        + '<div class="reg-card-header"><div>'
        + '<div class="reg-card-title">' + escHtml(s.name) + '</div>'
        + '<a class="reg-card-url" href="' + safeHref(s.url) + '" target="_blank" rel="noopener">' + escHtml(s.url) + '</a>'
        + '</div></div>'
        + '<div class="reg-card-meta">'
        + '<div><strong>Protocol:</strong> ' + escHtml(s.protocol) + '</div>'
        + '<div><strong>Provider:</strong> ' + escHtml(s.provider || '—') + '</div>'
        + '<div><strong>Category:</strong> ' + escHtml(s.category || '—') + '</div>'
        + '<div><strong>Price:</strong> ' + price + '</div>'
        + '<div><strong>Asset:</strong> ' + escHtml(s.payment_asset || '—') + '</div>'
        + '<div><strong>Network:</strong> ' + escHtml(s.payment_network || '—') + '</div>'
        + '<div><strong>Contact:</strong> ' + escHtml(s.contact_email || '—') + '</div>'
        + '<div><strong>Registered:</strong> ' + date + '</div>'
        + '</div>'
        + '<div class="reg-card-verify">'
        + '<span class="verify-tag ok">HTTP ' + (s.health_status === 'healthy' ? '402' : '?') + '</span>'
        + '<span class="verify-tag' + (s.verified ? ' ok' : '') + '">verified: ' + (s.verified ? 'yes' : 'no') + '</span>'
        + (s.domain_verified ? '<span class="verify-tag ok">domain verified</span>' : '')
        + '</div>'
        + '<div class="reg-card-actions">'
        + '<button class="btn-approve" data-id="' + escHtml(s.id) + '">Approve</button>'
        + '<button class="btn-reject" data-id="' + escHtml(s.id) + '" data-name="' + escHtml(s.name) + '">Reject</button>'
        + '</div></div>'
    }

    // ─── Manage card renderer (status badge + delete) ────────────────────────

    function renderManageCard(s) {
      var price = '—'
      if (s.price_usd != null) price = '$' + Number(s.price_usd).toFixed(4)
      else if (s.price_sats != null) price = s.price_sats + ' sats'
      var date = s.registered_at ? new Date(s.registered_at + (s.registered_at.endsWith('Z') ? '' : 'Z')).toLocaleDateString() : '—'
      var status = s.status || 'unknown'
      var badgeClass = ['active','pending','rejected'].includes(status) ? status : 'unknown'
      return '<div class="reg-card" id="card-' + escHtml(s.id) + '">'
        + '<div class="reg-card-header">'
        + '<div>'
        + '<div class="reg-card-title">' + escHtml(s.name) + '</div>'
        + '<a class="reg-card-url" href="' + safeHref(s.url) + '" target="_blank" rel="noopener">' + escHtml(s.url) + '</a>'
        + '</div>'
        + '<span class="status-badge ' + badgeClass + '">' + escHtml(status) + '</span>'
        + '</div>'
        + '<div class="reg-card-meta">'
        + '<div><strong>Protocol:</strong> ' + escHtml(s.protocol) + '</div>'
        + '<div><strong>Provider:</strong> ' + escHtml(s.provider || '—') + '</div>'
        + '<div><strong>Category:</strong> ' + escHtml(s.category || '—') + '</div>'
        + '<div><strong>Price:</strong> ' + price + '</div>'
        + '<div><strong>Asset:</strong> ' + escHtml(s.payment_asset || '—') + '</div>'
        + '<div><strong>Network:</strong> ' + escHtml(s.payment_network || '—') + '</div>'
        + '<div><strong>Contact:</strong> ' + escHtml(s.contact_email || '—') + '</div>'
        + '<div><strong>Registered:</strong> ' + date + '</div>'
        + '</div>'
        + '<div class="reg-card-verify">'
        + '<span class="verify-tag' + (s.health_status === 'healthy' ? ' ok' : '') + '">'
        + escHtml(s.health_status || 'unknown') + '</span>'
        + '<span class="verify-tag' + (s.verified ? ' ok' : '') + '">verified: ' + (s.verified ? 'yes' : 'no') + '</span>'
        + (s.domain_verified ? '<span class="verify-tag ok">domain verified</span>' : '')
        + (s.approval_reason ? '<span class="verify-tag">' + escHtml(s.approval_reason) + '</span>' : '')
        + '</div>'
        + '<div class="reg-card-actions" style="justify-content:flex-end">'
        + '<button class="btn-delete" data-id="' + escHtml(s.id) + '" data-name="' + escHtml(s.name) + '">Delete</button>'
        + '</div></div>'
    }

    // ─── Load pending ────────────────────────────────────────────────────────

    async function loadPending() {
      var res = await apiFetch('/admin/pending')
      if (!res) return
      var data = await res.json()
      var list = document.getElementById('pending-list')
      var count = document.getElementById('pending-count')
      count.textContent = data.total
      if (data.services.length === 0) {
        list.innerHTML = '<div class="empty-state">No pending registrations. You are all caught up.</div>'
        return
      }
      list.innerHTML = data.services.map(renderPendingCard).join('')
    }

    // ─── Load recent ─────────────────────────────────────────────────────────

    async function loadRecent() {
      var list = document.getElementById('recent-list')
      list.innerHTML = '<div class="empty-state">Loading...</div>'
      var res = await apiFetch('/admin/recent?limit=50')
      if (!res) return
      var data = await res.json()
      if (data.services.length === 0) {
        list.innerHTML = '<div class="empty-state">No registered services yet.</div>'
        return
      }
      list.innerHTML = data.services.map(renderManageCard).join('')
    }

    // ─── Search ──────────────────────────────────────────────────────────────

    document.getElementById('search-form').addEventListener('submit', async function(e) {
      e.preventDefault()
      var q = document.getElementById('search-input').value.trim()
      if (!q) return
      var results = document.getElementById('search-results')
      results.innerHTML = '<div class="empty-state">Searching...</div>'
      var res = await apiFetch('/admin/search?q=' + encodeURIComponent(q) + '&limit=50')
      if (!res) return
      var data = await res.json()
      if (data.services.length === 0) {
        results.innerHTML = '<div class="empty-state">No results for \u201c' + escHtml(q) + '\u201d.</div>'
        return
      }
      results.innerHTML = data.services.map(renderManageCard).join('')
    })

    // ─── Approve / Reject (pending panel) ───────────────────────────────────

    async function approveService(id, btn) {
      btn.disabled = true
      var res = await apiFetch('/admin/approve/' + id, { method: 'POST' })
      if (!res) return
      if (res.ok) {
        document.getElementById('card-' + id).remove()
        toast('Service approved', true)
        updatePendingCount(-1)
      } else {
        var body = await res.json().catch(function() { return {} })
        toast(body.error || 'Approve failed', false)
        btn.disabled = false
      }
    }

    async function rejectService(id, name, btn) {
      if (!confirm('Reject \u201c' + name + '\u201d?')) return
      btn.disabled = true
      var res = await apiFetch('/admin/reject/' + id, { method: 'POST' })
      if (!res) return
      if (res.ok) {
        document.getElementById('card-' + id).remove()
        toast('Service rejected', true)
        updatePendingCount(-1)
      } else {
        var body = await res.json().catch(function() { return {} })
        toast(body.error || 'Reject failed', false)
        btn.disabled = false
      }
    }

    function updatePendingCount(delta) {
      var el = document.getElementById('pending-count')
      var n = Math.max(0, (parseInt(el.textContent) || 0) + delta)
      el.textContent = n
      if (n === 0) {
        document.getElementById('pending-list').innerHTML =
          '<div class="empty-state">No pending registrations. You are all caught up.</div>'
      }
    }

    // ─── Delete (recent + search panels) ────────────────────────────────────

    async function deleteService(id, name, btn) {
      if (!confirm('Delete \u201c' + name + '\u201d? This cannot be undone.')) return
      btn.disabled = true
      var res = await apiFetch('/admin/services/' + id, { method: 'DELETE' })
      if (!res) return
      if (res.ok) {
        var card = document.getElementById('card-' + id)
        if (card) card.remove()
        toast('Deleted', true)
      } else {
        var body = await res.json().catch(function() { return {} })
        toast(body.error || 'Delete failed', false)
        btn.disabled = false
      }
    }

    // ─── Event delegation ────────────────────────────────────────────────────

    document.getElementById('dashboard').addEventListener('click', function(e) {
      if (!e.target.closest('#panel-pending, #panel-recent, #panel-search')) return
      var btn = e.target.closest('.btn-approve, .btn-reject, .btn-delete')
      if (!btn) return
      if (btn.classList.contains('btn-approve')) {
        approveService(btn.dataset.id, btn)
      } else if (btn.classList.contains('btn-reject')) {
        rejectService(btn.dataset.id, btn.dataset.name, btn)
      } else if (btn.classList.contains('btn-delete')) {
        deleteService(btn.dataset.id, btn.dataset.name, btn)
      }
    })

    // ─── Domains ──────────────────────────────────────────────────────────

    async function loadDomains() {
      var el = document.getElementById('domains-content')
      el.innerHTML = '<div class="empty-state">Loading domain data...</div>'
      var res = await apiFetch('/admin/domains')
      if (!res) return
      if (!res.ok) {
        el.innerHTML = '<div class="empty-state">Failed to load domain data.</div>'
        return
      }
      var d = await res.json()
      if (d.domains.length === 0) {
        el.innerHTML = '<div class="empty-state">No domain claims yet.</div>'
        return
      }
      var html = '<table class="admin-table"><thead><tr>'
        + '<th scope="col">Domain</th><th scope="col">Status</th><th scope="col">Endpoints</th><th scope="col">Contact</th><th scope="col">Claimed</th><th scope="col">Verified</th><th scope="col">Actions</th>'
        + '</tr></thead><tbody>'
      for (var i = 0; i < d.domains.length; i++) {
        var dm = d.domains[i]
        var statusClass = dm.status === 'verified' ? 'verified' : dm.status === 'pending' ? 'pending' : dm.status === 'revoked' ? 'revoked' : 'expired'
        var claimed = dm.claimed_at ? new Date(dm.claimed_at + (dm.claimed_at.endsWith('Z') ? '' : 'Z')).toLocaleDateString() : '—'
        var verified = dm.verified_at ? new Date(dm.verified_at + (dm.verified_at.endsWith('Z') ? '' : 'Z')).toLocaleDateString() : '—'
        html += '<tr>'
          + '<td style="font-family:var(--mono);font-size:12px">' + escHtml(dm.domain) + '</td>'
          + '<td><span class="status-badge ' + statusClass + '">' + escHtml(dm.status) + '</span></td>'
          + '<td>' + (dm.endpoint_count || 0) + '</td>'
          + '<td>' + escHtml(dm.contact_email || '—') + '</td>'
          + '<td>' + claimed + '</td>'
          + '<td>' + verified + '</td>'
          + '<td><button class="btn-reset-domain" data-domain="' + escHtml(dm.domain) + '" style="padding:4px 12px;background:transparent;border:1px solid var(--yellow);border-radius:4px;color:var(--yellow);cursor:pointer;font-size:12px;font-family:var(--sans)">Reset</button></td>'
          + '</tr>'
      }
      html += '</tbody></table>'
      el.innerHTML = html
    }

    // ─── Domain Reset ────────────────────────────────────────────────────

    async function resetDomain(domain, btn) {
      if (!confirm('Reset verification for ' + domain + '? Provider will need to re-verify.')) return
      btn.disabled = true
      var res = await apiFetch('/admin/domains/' + encodeURIComponent(domain) + '/reset', { method: 'POST' })
      if (!res) { btn.disabled = false; return }
      if (!res.ok) {
        var body = await res.json().catch(function() { return {} })
        toast(body.error || 'Reset failed', false)
        btn.disabled = false
        return
      }
      var data = await res.json()
      // Show modal with new credentials
      var modal = document.createElement('div')
      modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;z-index:200'
      modal.innerHTML = '<div style="background:var(--bg-surface);border:1px solid var(--border);border-radius:12px;padding:28px;max-width:560px;width:90%">'
        + '<h3 style="margin:0 0 8px;color:var(--text-bright)">Domain Reset: ' + escHtml(domain) + '</h3>'
        + '<p style="color:var(--yellow);font-size:13px;font-weight:600;margin:0 0 16px">Copy this token now \u2014 it won\u2019t be shown again.</p>'
        + '<div style="font-size:13px;color:var(--text-muted);margin-bottom:8px"><strong>Verification Token</strong></div>'
        + '<div style="font-family:var(--mono);font-size:12px;background:var(--bg);padding:10px;border-radius:6px;word-break:break-all;margin-bottom:12px;color:var(--text-bright)">' + escHtml(data.verification_token) + '</div>'
        + '<div style="font-size:13px;color:var(--text-muted);margin-bottom:8px"><strong>Verification Hash</strong></div>'
        + '<div style="font-family:var(--mono);font-size:12px;background:var(--bg);padding:10px;border-radius:6px;word-break:break-all;margin-bottom:12px;color:var(--text-bright)">' + escHtml(data.verification_hash) + '</div>'
        + '<div style="font-size:13px;color:var(--text-muted);margin-bottom:8px"><strong>Verification URL</strong></div>'
        + '<div style="font-family:var(--mono);font-size:12px;background:var(--bg);padding:10px;border-radius:6px;word-break:break-all;margin-bottom:12px;color:var(--text-bright)">' + escHtml(data.verification_url) + '</div>'
        + '<p style="font-size:13px;color:var(--text-muted);margin:0 0 16px">' + escHtml(data.instructions) + '</p>'
        + '<button id="reset-modal-close" style="padding:8px 20px;background:var(--accent);color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:13px;font-family:var(--sans)">Close</button>'
        + '</div>'
      document.body.appendChild(modal)
      modal.querySelector('#reset-modal-close').addEventListener('click', function() {
        modal.remove()
      })
      modal.addEventListener('click', function(e) {
        if (e.target === modal) modal.remove()
      })
      // Refresh domains table
      tabLoaded.domains = false
      loadDomains()
    }

    document.getElementById('panel-domains').addEventListener('click', function(e) {
      var btn = e.target.closest('.btn-reset-domain')
      if (btn) resetDomain(btn.dataset.domain, btn)
    })

    // ─── Failed Registrations ─────────────────────────────────────────────

    async function loadFailed() {
      var el = document.getElementById('failed-content')
      el.innerHTML = '<div class="empty-state">Loading failed registrations...</div>'
      var res = await apiFetch('/admin/failed-registrations')
      if (!res) return
      if (!res.ok) {
        el.innerHTML = '<div class="empty-state">Failed to load data.</div>'
        return
      }
      var d = await res.json()
      var countEl = document.getElementById('failed-count')
      countEl.textContent = d.total || 0
      if (d.attempts.length === 0) {
        el.innerHTML = '<div class="empty-state">No failed registration attempts.</div>'
        return
      }
      var html = '<table class="admin-table"><thead><tr>'
        + '<th scope="col">URL</th><th scope="col">Protocol</th><th scope="col">Provider</th><th scope="col">Failure Reason</th><th scope="col">HTTP</th><th scope="col">When</th>'
        + '</tr></thead><tbody>'
      for (var i = 0; i < d.attempts.length; i++) {
        var a = d.attempts[i]
        var when = a.attempted_at ? new Date(a.attempted_at + (a.attempted_at.endsWith('Z') ? '' : 'Z')).toLocaleString() : '—'
        html += '<tr>'
          + '<td style="font-family:var(--mono);font-size:12px;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escHtml(a.url) + '</td>'
          + '<td>' + escHtml(a.protocol) + '</td>'
          + '<td>' + escHtml(a.provider || '—') + '</td>'
          + '<td style="max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + escHtml(a.failure_reason) + '">' + escHtml(a.failure_reason) + '</td>'
          + '<td>' + (a.probe_http_status || '—') + '</td>'
          + '<td style="white-space:nowrap">' + when + '</td>'
          + '</tr>'
      }
      html += '</tbody></table>'
      el.innerHTML = html
    }

    // ─── Traffic ───────────────────────────────────────────────────────────

    function classifyAgent(ua) {
      if (!ua) return 'API'
      if (ua.includes('402index-mcp')) return 'MCP'
      if (ua.includes('bot') || ua.includes('crawler') || ua.includes('Bot')) return 'Bot'
      if (ua.includes('Mozilla')) return 'Browser'
      return 'API'
    }

    function agentBadge(type) {
      var colors = { MCP: 'var(--green)', Browser: 'var(--accent)', Bot: 'var(--yellow)', API: 'var(--text-muted)' }
      return '<span style="display:inline-block;padding:2px 8px;border-radius:4px;font-size:11px;background:rgba(124,138,255,0.1);color:' + (colors[type] || 'var(--text-muted)') + '">' + type + '</span>'
    }

    async function loadTraffic() {
      var el = document.getElementById('traffic-content')
      el.innerHTML = '<div class="empty-state">Loading traffic data...</div>'
      var res = await apiFetch('/admin/traffic')
      if (!res) return
      if (!res.ok) {
        el.innerHTML = '<div class="empty-state">Failed to load traffic data.</div>'
        return
      }
      var d = await res.json()
      var html = ''

      // Summary cards
      html += '<div class="traffic-cards">'
      html += '<div class="traffic-card"><div class="traffic-card-value">' + (d.summary.today || 0) + '</div><div class="traffic-card-label">Queries today</div></div>'
      html += '<div class="traffic-card"><div class="traffic-card-value">' + (d.summary.week || 0) + '</div><div class="traffic-card-label">Queries (7 days)</div></div>'
      html += '<div class="traffic-card"><div class="traffic-card-value">' + (d.summary.uniqueAgentsToday || 0) + '</div><div class="traffic-card-label">Unique agents today</div></div>'
      html += '<div class="traffic-card"><div class="traffic-card-value">' + (d.summary.mcpToday || 0) + '</div><div class="traffic-card-label">MCP queries today</div></div>'
      html += '</div>'

      // Queries per hour (CSS bar chart)
      if (d.hourly && d.hourly.length > 0) {
        var maxH = Math.max.apply(null, d.hourly.map(function(h) { return h.total })) || 1
        html += '<h3 style="margin:24px 0 12px">Queries Per Hour (24h)</h3>'
        html += '<div class="traffic-bars">'
        for (var i = 0; i < d.hourly.length; i++) {
          var h = d.hourly[i]
          var pct = Math.round((h.total / maxH) * 100)
          var mcpPct = h.total > 0 ? Math.round((h.mcp_count / h.total) * 100) : 0
          var label = h.hour.split(' ')[1] || h.hour
          html += '<div class="traffic-bar-col" title="' + h.hour + ': ' + h.total + ' total, ' + h.mcp_count + ' MCP">'
          html += '<div class="traffic-bar" style="height:' + pct + '%">'
          if (mcpPct > 0) html += '<div class="traffic-bar-mcp" style="height:' + mcpPct + '%"></div>'
          html += '</div>'
          html += '<div class="traffic-bar-label">' + label + '</div>'
          html += '</div>'
        }
        html += '</div>'
        html += '<div style="font-size:11px;color:var(--text-muted);margin-top:4px"><span style="display:inline-block;width:8px;height:8px;background:var(--accent);border-radius:2px;margin-right:4px"></span>Browser/API <span style="display:inline-block;width:8px;height:8px;background:var(--green);border-radius:2px;margin:0 4px 0 12px"></span>MCP</div>'
      }

      // MCP summary
      if (d.mcpSummary) {
        var m = d.mcpSummary
        html += '<h3 style="margin:24px 0 12px">MCP Server Traffic</h3>'
        html += '<div class="traffic-card" style="max-width:480px"><div class="traffic-card-label">'
        html += m.total + ' total queries &middot; ' + m.activeDays + ' active days'
        if (m.firstSeen) html += ' &middot; First seen: ' + m.firstSeen.split('T')[0]
        if (m.lastSeen) html += ' &middot; Last: ' + m.lastSeen.split('T')[0]
        html += '</div></div>'
      }

      // Top search terms
      if (d.topSearches && d.topSearches.length > 0) {
        html += '<h3 style="margin:24px 0 12px">Top Search Terms (7 days)</h3>'
        html += '<table class="admin-table"><thead><tr><th scope="col">Search Term</th><th scope="col">Count</th></tr></thead><tbody>'
        for (var j = 0; j < d.topSearches.length; j++) {
          html += '<tr><td>' + escHtml(d.topSearches[j].query_text) + '</td><td>' + d.topSearches[j].count + '</td></tr>'
        }
        html += '</tbody></table>'
      }

      // Top user-agents
      if (d.topAgents && d.topAgents.length > 0) {
        html += '<h3 style="margin:24px 0 12px">Top User-Agents (7 days)</h3>'
        html += '<table class="admin-table"><thead><tr><th scope="col">User-Agent</th><th scope="col">Count</th><th scope="col">Type</th></tr></thead><tbody>'
        for (var k = 0; k < d.topAgents.length; k++) {
          var a = d.topAgents[k]
          html += '<tr><td style="max-width:400px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escHtml(a.user_agent || '(empty)') + '</td><td>' + a.count + '</td><td>' + agentBadge(classifyAgent(a.user_agent)) + '</td></tr>'
        }
        html += '</tbody></table>'
      }

      // Zero-result searches
      if (d.zeroResults && d.zeroResults.length > 0) {
        html += '<h3 style="margin:24px 0 12px">Zero-Result Searches (7 days)</h3>'
        html += '<p style="font-size:13px;color:var(--text-muted);margin-bottom:8px">Unmet demand — what people search for but do not find.</p>'
        html += '<table class="admin-table"><thead><tr><th scope="col">Search Term</th><th scope="col">Filters</th><th scope="col">Count</th></tr></thead><tbody>'
        for (var z = 0; z < d.zeroResults.length; z++) {
          var zr = d.zeroResults[z]
          html += '<tr><td>' + escHtml(zr.query_text) + '</td><td style="font-size:12px;color:var(--text-muted)">' + escHtml(zr.filters || '—') + '</td><td>' + zr.count + '</td></tr>'
        }
        html += '</tbody></table>'
      }

      el.innerHTML = html || '<div class="empty-state">No traffic data yet.</div>'
    }

    // ─── Protocol Changes ──────────────────────────────────────────────────

    async function loadProtocolChanges() {
      var el = document.getElementById('pc-content')
      el.innerHTML = '<div class="empty-state">Loading protocol changes...</div>'
      var res = await apiFetch('/admin/protocol-changes')
      if (!res) return
      if (!res.ok) {
        el.innerHTML = '<div class="empty-state">Failed to load protocol changes.</div>'
        return
      }
      var d = await res.json()
      var countEl = document.getElementById('pc-count')
      countEl.textContent = d.total || 0
      if (d.changes.length === 0) {
        el.innerHTML = '<div class="empty-state">No pending protocol changes detected.</div>'
        return
      }
      var html = '<table class="admin-table"><thead><tr>'
        + '<th scope="col">URL</th><th scope="col">Registered</th><th scope="col">Detected</th><th scope="col">Type</th>'
        + '<th scope="col">Count</th><th scope="col">First Detected</th><th scope="col">Last Detected</th>'
        + '<th scope="col">Contact</th><th scope="col">Actions</th>'
        + '</tr></thead><tbody>'
      for (var i = 0; i < d.changes.length; i++) {
        var c = d.changes[i]
        var typeColor = c.type === 'addition' ? 'var(--green)' : 'var(--red)'
        var first = c.first_detected_at ? new Date(c.first_detected_at + (c.first_detected_at.endsWith('Z') ? '' : 'Z')).toLocaleDateString() : '\u2014'
        var last = c.last_detected_at ? new Date(c.last_detected_at + (c.last_detected_at.endsWith('Z') ? '' : 'Z')).toLocaleDateString() : '\u2014'
        html += '<tr id="pc-row-' + escHtml(c.id) + '">'
          + '<td style="font-family:var(--mono);font-size:12px;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escHtml(c.url) + '</td>'
          + '<td>' + escHtml(c.registered_protocol) + '</td>'
          + '<td>' + escHtml(c.detected_protocol) + '</td>'
          + '<td style="color:' + typeColor + ';font-weight:600">' + escHtml(c.type) + '</td>'
          + '<td style="font-size:18px;font-weight:700;text-align:center">' + c.detection_count + '</td>'
          + '<td style="white-space:nowrap">' + first + '</td>'
          + '<td style="white-space:nowrap">' + last + '</td>'
          + '<td>' + escHtml(c.contact_email || '\u2014') + '</td>'
          + '<td style="white-space:nowrap">'
        if (c.type === 'addition' && c.status === 'pending') {
          html += '<button class="btn-pc-approve btn-approve" data-pc-id="' + escHtml(c.id) + '" style="padding:4px 12px;font-size:12px;margin-right:6px">Create Row</button>'
        }
        if (c.status === 'pending') {
          html += '<button class="btn-pc-dismiss btn-reject" data-pc-id="' + escHtml(c.id) + '" style="padding:4px 12px;font-size:12px">Dismiss</button>'
        }
        html += '</td></tr>'
      }
      html += '</tbody></table>'
      el.innerHTML = html
    }

    async function approveProtocolChange(id, btn) {
      btn.disabled = true
      var res = await apiFetch('/admin/protocol-changes/' + id + '/approve', { method: 'POST' })
      if (!res) { btn.disabled = false; return }
      if (res.ok) {
        toast('Protocol change approved — sibling created', true)
        tabLoaded['protocol-changes'] = false
        loadProtocolChanges()
      } else {
        var body = await res.json().catch(function() { return {} })
        toast(body.error || 'Approve failed', false)
        btn.disabled = false
      }
    }

    async function dismissProtocolChange(id, btn) {
      btn.disabled = true
      var res = await apiFetch('/admin/protocol-changes/' + id + '/dismiss', { method: 'POST' })
      if (!res) { btn.disabled = false; return }
      if (res.ok) {
        var row = document.getElementById('pc-row-' + id)
        if (row) row.remove()
        toast('Protocol change dismissed', true)
        var countEl = document.getElementById('pc-count')
        var n = Math.max(0, (parseInt(countEl.textContent) || 0) - 1)
        countEl.textContent = n
      } else {
        var body = await res.json().catch(function() { return {} })
        toast(body.error || 'Dismiss failed', false)
        btn.disabled = false
      }
    }

    document.getElementById('panel-protocol-changes').addEventListener('click', function(e) {
      var btn = e.target.closest('.btn-pc-approve, .btn-pc-dismiss')
      if (!btn) return
      if (btn.classList.contains('btn-pc-approve')) {
        approveProtocolChange(btn.dataset.pcId, btn)
      } else if (btn.classList.contains('btn-pc-dismiss')) {
        dismissProtocolChange(btn.dataset.pcId, btn)
      }
    })

    // ─── Operational helpers ─────────────────────────────────────────────────

    function fmtOpsDate(ts) {
      if (ts === null || ts === undefined || ts === '') return '\u2014'
      var d = typeof ts === 'number'
        ? new Date(ts)
        : new Date(String(ts).endsWith('Z') || String(ts).includes('T') ? ts : String(ts) + 'Z')
      if (isNaN(d.getTime())) return escHtml(ts)
      return escHtml(d.toLocaleString())
    }

    function shortHash(val, len) {
      if (typeof val !== 'string' || !val) return '\u2014'
      var n = len || 16
      return escHtml(val.length > n ? val.slice(0, n) + '\u2026' : val)
    }

    function fmtBytes(bytes) {
      if (typeof bytes !== 'number' || !isFinite(bytes)) return '\u2014'
      if (bytes < 1024) return escHtml(bytes) + ' B'
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
      return (bytes / (1024 * 1024)).toFixed(2) + ' MB'
    }

    // ─── Backups Tab ─────────────────────────────────────────────────────────

    async function loadBackups() {
      var el = document.getElementById('backups-content')
      el.innerHTML = '<div class="empty-state">Loading backup status...</div>'
      var res = await apiFetch('/admin/backup/status')
      if (!res) return
      if (!res.ok) {
        var errBody = await res.json().catch(function() { return {} })
        el.innerHTML = '<div class="ops-header"><h2>SQLite Restic Backups</h2><button class="btn-ops-refresh" data-refresh="backups">Refresh</button></div>'
          + '<div class="ops-banner error">' + escHtml(errBody.error || 'Failed to load backup status') + '</div>'
        return
      }
      var data = await res.json()
      var b = data.backup || {}
      var stateLabel = !b.enabled ? 'Disabled' : b.in_progress ? 'In Progress' : b.stale ? 'Stale' : 'Healthy'
      var stateBadge = !b.enabled ? 'unknown' : b.in_progress ? 'pending' : b.stale ? 'rejected' : 'active'
      var verifyLabel = b.last_verify_ok === true ? 'OK' : b.last_verify_ok === false ? 'Failed' : '\u2014'

      var html = '<div class="ops-header">'
        + '<h2>SQLite Restic Backups <span class="status-badge ' + stateBadge + '" style="margin-left:8px">' + escHtml(stateLabel) + '</span></h2>'
        + '<div class="ops-controls">'
        + '<button class="btn-backup-run"' + (!b.enabled || b.in_progress ? ' disabled' : '') + '>Run Backup Now</button>'
        + '<button class="btn-backup-verify"' + (!b.enabled || b.in_progress ? ' disabled' : '') + '>Verify Backup</button>'
        + '<button class="btn-ops-refresh" data-refresh="backups">Refresh</button>'
        + '</div></div>'

      if (b.last_error) {
        html += '<div class="ops-banner error"><strong>Last Error:</strong> ' + escHtml(b.last_error) + '</div>'
      }

      html += '<div class="traffic-cards">'
        + '<div class="traffic-card"><div class="traffic-card-value">' + (b.enabled ? 'Yes' : 'No') + '</div><div class="traffic-card-label">Enabled</div></div>'
        + '<div class="traffic-card"><div class="traffic-card-value">' + (b.age_hours !== null && b.age_hours !== undefined ? escHtml(b.age_hours) + 'h' : '\u2014') + '</div><div class="traffic-card-label">Backup Age</div></div>'
        + '<div class="traffic-card"><div class="traffic-card-value">' + fmtBytes(b.last_bytes) + '</div><div class="traffic-card-label">Last Snapshot Size</div></div>'
        + '<div class="traffic-card"><div class="traffic-card-value">' + escHtml(b.consecutive_failures != null ? b.consecutive_failures : 0) + '</div><div class="traffic-card-label">Consecutive Failures</div></div>'
        + '</div>'

      html += '<table class="admin-table"><thead><tr>'
        + '<th scope="col">Field</th><th scope="col">Value</th>'
        + '</tr></thead><tbody>'
        + '<tr><td>Last Success</td><td>' + fmtOpsDate(b.last_success_at) + '</td></tr>'
        + '<tr><td>Snapshot ID</td><td class="ops-mono">' + escHtml(b.last_snapshot_id || '\u2014') + '</td></tr>'
        + '<tr><td>Lock Held</td><td>' + (b.last_lock_ms !== null && b.last_lock_ms !== undefined ? escHtml(b.last_lock_ms) + ' ms' : '\u2014') + '</td></tr>'
        + '<tr><td>In Progress</td><td>' + (b.in_progress ? 'Yes' : 'No') + '</td></tr>'
        + '<tr><td>Last Verification</td><td>' + fmtOpsDate(b.last_verify_at) + ' (' + escHtml(verifyLabel) + ')</td></tr>'
        + '</tbody></table>'

      el.innerHTML = html
    }

    async function triggerBackup(endpoint, label, btn) {
      if (!confirm(label + '?')) return
      btn.disabled = true
      var res = await apiFetch(endpoint, { method: 'POST' })
      if (!res) { btn.disabled = false; return }
      var body = await res.json().catch(function() { return {} })
      if (res.ok) {
        toast(label + ' succeeded', true)
      } else {
        toast(body.error || (label + ' failed'), false)
      }
      loadBackups()
    }

    document.getElementById('panel-backups').addEventListener('click', function(e) {
      var refreshBtn = e.target.closest('.btn-ops-refresh')
      if (refreshBtn) { loadBackups(); return }
      var runBtn = e.target.closest('.btn-backup-run')
      if (runBtn) { triggerBackup('/admin/backup', 'Run SQLite backup now', runBtn); return }
      var verBtn = e.target.closest('.btn-backup-verify')
      if (verBtn) { triggerBackup('/admin/backup/verify', 'Verify restic backup', verBtn); return }
    })

    // ─── Loss-Ledger Tab ─────────────────────────────────────────────────────

    var lossLedgerDays = 'all'

    async function loadLossLedger() {
      var el = document.getElementById('loss-ledger-content')
      el.innerHTML = '<div class="empty-state">Loading loss ledger...</div>'
      var qs = lossLedgerDays && lossLedgerDays !== 'all' ? '?days=' + encodeURIComponent(lossLedgerDays) : ''
      var res = await apiFetch('/admin/loss-ledger' + qs)
      if (!res) return
      if (!res.ok) {
        var errBody = await res.json().catch(function() { return {} })
        el.innerHTML = '<div class="ops-header"><h2>Router Loss Ledger &amp; Merkle Receipts</h2><button class="btn-ops-refresh" data-refresh="loss-ledger">Refresh</button></div>'
          + '<div class="ops-banner error">' + escHtml(errBody.error || 'Failed to load loss ledger') + '</div>'
        return
      }
      var d = await res.json()
      var s = d.summary || {}
      var sync = d.sync || {}
      var rec = d.receipts || {}

      var html = '<div class="ops-header">'
        + '<h2>Router Loss Ledger &amp; Merkle Receipts</h2>'
        + '<div class="ops-controls">'
        + '<select id="loss-ledger-days" class="ops-select" aria-label="Time window">'
        + '<option value="all"' + (lossLedgerDays === 'all' ? ' selected' : '') + '>All time</option>'
        + '<option value="7"' + (lossLedgerDays === '7' ? ' selected' : '') + '>Last 7 days</option>'
        + '<option value="30"' + (lossLedgerDays === '30' ? ' selected' : '') + '>Last 30 days</option>'
        + '<option value="90"' + (lossLedgerDays === '90' ? ' selected' : '') + '>Last 90 days</option>'
        + '</select>'
        + '<button class="btn-ops-refresh" data-refresh="loss-ledger">Refresh</button>'
        + '</div></div>'

      html += '<div class="traffic-cards">'
        + '<div class="traffic-card"><div class="traffic-card-value">' + escHtml(s.total_outcomes != null ? s.total_outcomes : 0) + '</div><div class="traffic-card-label">Total Outcomes</div></div>'
        + '<div class="traffic-card"><div class="traffic-card-value">' + escHtml(s.delivered_count != null ? s.delivered_count : 0) + ' / ' + escHtml(s.failed_count != null ? s.failed_count : 0) + '</div><div class="traffic-card-label">Delivered / Failed</div></div>'
        + '<div class="traffic-card"><div class="traffic-card-value">$' + Number(s.settled_usd || 0).toFixed(4) + '</div><div class="traffic-card-label">Settled USD</div></div>'
        + '<div class="traffic-card"><div class="traffic-card-value">' + escHtml(s.settled_sats != null ? s.settled_sats : 0) + '</div><div class="traffic-card-label">Settled Sats</div></div>'
        + '<div class="traffic-card"><div class="traffic-card-value">' + escHtml(s.absorbed_loss_sats != null ? s.absorbed_loss_sats : 0) + '</div><div class="traffic-card-label">Absorbed Loss Sats</div></div>'
        + '<div class="traffic-card"><div class="traffic-card-value">' + (Number(s.loss_rate || 0) * 100).toFixed(2) + '%</div><div class="traffic-card-label">Loss Rate</div></div>'
        + '</div>'

      html += '<div class="ops-banner"><strong>Outcomes Sync Watermark:</strong> seq ' + escHtml(sync.since_seq != null ? sync.since_seq : 0)
        + ' &middot; <strong>Last Synced:</strong> ' + fmtOpsDate(sync.last_synced_at) + '</div>'

      // Merkle Receipts Card
      var recStatus = rec.status || 'degraded'
      var recBadge = recStatus === 'active' ? 'active' : recStatus === 'disabled' ? 'unknown' : recStatus === 'unconfigured' ? 'pending' : 'rejected'
      var recBannerClass = recStatus === 'active' ? 'ok' : recStatus === 'degraded' ? 'error' : recStatus === 'unconfigured' ? 'warn' : ''
      html += '<h3 class="ops-section-title">Signed Merkle Delivery Receipts <span class="status-badge ' + recBadge + '" style="margin-left:8px">' + escHtml(recStatus) + '</span></h3>'
      if (recStatus === 'disabled') {
        html += '<div class="ops-banner">Merkle receipts are currently disabled on router (<code>ROUTER_RECEIPTS_ENABLED</code> not set).</div>'
      } else if (recStatus === 'unconfigured' || recStatus === 'degraded') {
        html += '<div class="ops-banner ' + recBannerClass + '">' + escHtml(rec.error || 'Merkle receipt telemetry unavailable') + '</div>'
      } else {
        html += '<div class="ops-banner ok">'
          + '<strong>Count:</strong> ' + escHtml(rec.count != null ? rec.count : 0)
          + ' &middot; <strong>Latest Seq:</strong> ' + escHtml(rec.latest_seq != null ? rec.latest_seq : '\u2014')
          + ' &middot; <strong>Key ID:</strong> <span class="ops-mono">' + escHtml(rec.public_key_id || '\u2014') + '</span>'
          + ' &middot; <strong>Tree Root:</strong> <span class="ops-mono" title="' + escHtml(rec.tree_root || '') + '">' + shortHash(rec.tree_root, 24) + '</span>'
          + '</div>'
        if (Array.isArray(rec.recent_receipts) && rec.recent_receipts.length > 0) {
          html += '<table class="admin-table"><thead><tr>'
            + '<th scope="col">Seq</th><th scope="col">Service</th><th scope="col">Rail</th><th scope="col">Delivered</th><th scope="col">Charged USD</th><th scope="col">Loss Sats</th><th scope="col">Leaf Hash</th><th scope="col">Created</th>'
            + '</tr></thead><tbody>'
          for (var rIdx = 0; rIdx < rec.recent_receipts.length; rIdx++) {
            var rr = rec.recent_receipts[rIdx] || {}
            html += '<tr>'
              + '<td>' + escHtml(rr.seq != null ? rr.seq : '\u2014') + '</td>'
              + '<td class="ops-mono">' + escHtml(rr.service_id || '\u2014') + '</td>'
              + '<td>' + escHtml(rr.rail || '\u2014') + '</td>'
              + '<td><span class="status-badge ' + (rr.delivered ? 'active' : 'rejected') + '">' + (rr.delivered ? 'yes' : 'no') + '</span></td>'
              + '<td>' + (rr.charged_usd != null ? '$' + Number(rr.charged_usd).toFixed(4) : '\u2014') + '</td>'
              + '<td>' + escHtml(rr.loss_sats != null ? rr.loss_sats : 0) + '</td>'
              + '<td class="ops-mono" title="' + escHtml(rr.leaf_hash || '') + '">' + shortHash(rr.leaf_hash, 16) + '</td>'
              + '<td>' + fmtOpsDate(rr.created_at) + '</td>'
              + '</tr>'
          }
          html += '</tbody></table>'
        }
      }

      // Failures by route
      html += '<h3 class="ops-section-title">Failures &amp; Absorbed Loss by Route</h3>'
      if (!d.by_route || d.by_route.length === 0) {
        html += '<div class="empty-state" style="padding:24px">No failed outcomes recorded in this window.</div>'
      } else {
        html += '<table class="admin-table"><thead><tr>'
          + '<th scope="col">Route</th><th scope="col">Total</th><th scope="col">Delivered</th><th scope="col">Failed</th><th scope="col">Loss Sats</th><th scope="col">Settled Sats</th><th scope="col">Settled USD</th>'
          + '</tr></thead><tbody>'
        for (var i = 0; i < d.by_route.length; i++) {
          var rt = d.by_route[i]
          html += '<tr>'
            + '<td class="ops-mono">' + escHtml(rt.route) + '</td>'
            + '<td>' + escHtml(rt.total) + '</td>'
            + '<td>' + escHtml(rt.delivered) + '</td>'
            + '<td>' + escHtml(rt.failed) + '</td>'
            + '<td>' + escHtml(rt.loss_sats) + '</td>'
            + '<td>' + escHtml(rt.settled_sats) + '</td>'
            + '<td>$' + Number(rt.settled_usd || 0).toFixed(4) + '</td>'
            + '</tr>'
        }
        html += '</tbody></table>'
      }

      // Failures by service
      html += '<h3 class="ops-section-title">Failures &amp; Absorbed Loss by Service</h3>'
      if (!d.by_service || d.by_service.length === 0) {
        html += '<div class="empty-state" style="padding:24px">No service-level losses recorded in this window.</div>'
      } else {
        html += '<table class="admin-table"><thead><tr>'
          + '<th scope="col">Service</th><th scope="col">Service ID</th><th scope="col">Total</th><th scope="col">Delivered</th><th scope="col">Failed</th><th scope="col">Loss Sats</th><th scope="col">Settled Sats</th><th scope="col">Settled USD</th>'
          + '</tr></thead><tbody>'
        for (var j = 0; j < d.by_service.length; j++) {
          var sv = d.by_service[j]
          html += '<tr>'
            + '<td>' + escHtml(sv.service_name || '\u2014') + '</td>'
            + '<td class="ops-mono">' + escHtml(sv.service_id) + '</td>'
            + '<td>' + escHtml(sv.total) + '</td>'
            + '<td>' + escHtml(sv.delivered) + '</td>'
            + '<td>' + escHtml(sv.failed) + '</td>'
            + '<td>' + escHtml(sv.loss_sats) + '</td>'
            + '<td>' + escHtml(sv.settled_sats) + '</td>'
            + '<td>$' + Number(sv.settled_usd || 0).toFixed(4) + '</td>'
            + '</tr>'
        }
        html += '</tbody></table>'
      }

      el.innerHTML = html
    }

    document.getElementById('panel-loss-ledger').addEventListener('click', function(e) {
      var refreshBtn = e.target.closest('.btn-ops-refresh')
      if (refreshBtn) loadLossLedger()
    })
    document.getElementById('panel-loss-ledger').addEventListener('change', function(e) {
      if (e.target && e.target.id === 'loss-ledger-days') {
        lossLedgerDays = e.target.value || 'all'
        loadLossLedger()
      }
    })

    // ─── Kill-Switch Tab ─────────────────────────────────────────────────────

    var ksIncludeInactive = false

    async function loadKillSwitch() {
      var el = document.getElementById('kill-switch-content')
      el.innerHTML = '<div class="empty-state">Loading kill switches...</div>'
      var qs = '?include_inactive=' + (ksIncludeInactive ? 'true' : 'false')
      var res = await apiFetch('/admin/kill-switch' + qs)
      if (!res) return
      if (!res.ok) {
        var errBody = await res.json().catch(function() { return {} })
        el.innerHTML = '<div class="ops-header"><h2>Instant Router Kill Switches</h2><button class="btn-ops-refresh" data-refresh="kill-switch">Refresh</button></div>'
          + '<div class="ops-banner error">' + escHtml(errBody.error || 'Failed to load kill switches') + '</div>'
        return
      }
      var data = await res.json()
      var list = Array.isArray(data.kill_switches) ? data.kill_switches : []
      var globalSwitch = list.find(function(k) { return k.scope === '*' && k.active === true })
      var globalActive = Boolean(globalSwitch)

      var html = '<div class="ops-header">'
        + '<h2>Instant Router Kill Switches</h2>'
        + '<div class="ops-controls">'
        + '<label style="font-size:13px;color:var(--text-muted);display:flex;align-items:center;gap:6px">'
        + '<input type="checkbox" id="ks-include-inactive"' + (ksIncludeInactive ? ' checked' : '') + ' /> Show inactive'
        + '</label>'
        + '<button class="btn-ops-refresh" data-refresh="kill-switch">Refresh</button>'
        + '</div></div>'

      // Global kill switch card
      html += '<div class="ops-banner ' + (globalActive ? 'error' : 'ok') + '" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px">'
        + '<div>'
        + '<strong>Global Kill Switch (<code>*</code>):</strong> '
        + '<span class="status-badge ' + (globalActive ? 'rejected' : 'active') + '" style="margin-left:6px">' + (globalActive ? 'ACTIVE (HALTED)' : 'INACTIVE') + '</span>'
        + (globalActive && globalSwitch.reason ? '<div style="margin-top:6px;color:var(--text-muted)">Reason: ' + escHtml(globalSwitch.reason) + '</div>' : '')
        + '</div>'
        + '<button class="btn-ks-global-toggle ' + (globalActive ? 'safe' : 'danger') + '" data-next-active="' + (globalActive ? 'false' : 'true') + '">'
        + (globalActive ? 'Deactivate Global Kill Switch' : 'Activate Global Kill Switch')
        + '</button>'
        + '</div>'

      // Targeted kill-switch form
      html += '<form id="ks-form" class="reg-card" style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">'
        + '<input type="text" id="ks-scope" class="ops-input" style="flex:1;min-width:200px" placeholder="Scope: *, principal:<name>, or vk:<id>" required />'
        + '<input type="text" id="ks-reason" class="ops-input" style="flex:1;min-width:200px" maxlength="500" placeholder="Reason (optional, max 500 chars)" />'
        + '<select id="ks-active" class="ops-select" aria-label="Kill switch action">'
        + '<option value="true">Activate</option>'
        + '<option value="false">Deactivate</option>'
        + '</select>'
        + '<button type="submit" class="btn-ks-submit">Apply</button>'
        + '</form>'

      // Table
      if (list.length === 0) {
        html += '<div class="empty-state" style="padding:30px">No kill switches found.</div>'
      } else {
        html += '<table class="admin-table"><thead><tr>'
          + '<th scope="col">Scope</th><th scope="col">Status</th><th scope="col">Reason</th><th scope="col">Actor</th><th scope="col">Updated</th><th scope="col">Actions</th>'
          + '</tr></thead><tbody>'
        for (var i = 0; i < list.length; i++) {
          var ks = list[i]
          html += '<tr>'
            + '<td class="ops-mono">' + escHtml(ks.scope) + '</td>'
            + '<td><span class="status-badge ' + (ks.active ? 'rejected' : 'unknown') + '">' + (ks.active ? 'active' : 'inactive') + '</span></td>'
            + '<td>' + escHtml(ks.reason || '\u2014') + '</td>'
            + '<td>' + escHtml(ks.actor || '\u2014') + '</td>'
            + '<td style="white-space:nowrap">' + fmtOpsDate(ks.updated_at_ms) + '</td>'
            + '<td>' + (ks.active ? '<button class="btn-ks-deactivate" data-scope="' + escHtml(ks.scope) + '">Deactivate</button>' : '\u2014') + '</td>'
            + '</tr>'
        }
        html += '</tbody></table>'
      }

      el.innerHTML = html
    }

    async function setKillSwitchState(scope, active, reason, btn) {
      if (btn) btn.disabled = true
      var res = await apiFetch('/admin/kill-switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: scope, active: active, reason: reason || null }),
      })
      if (!res) { if (btn) btn.disabled = false; return }
      var body = await res.json().catch(function() { return {} })
      if (res.ok) {
        toast((active ? 'Activated' : 'Deactivated') + ' kill switch for ' + scope, true)
        loadKillSwitch()
      } else {
        toast(body.error || 'Kill switch update failed', false)
        if (btn) btn.disabled = false
      }
    }

    document.getElementById('panel-kill-switch').addEventListener('click', function(e) {
      var refreshBtn = e.target.closest('.btn-ops-refresh')
      if (refreshBtn) { loadKillSwitch(); return }

      var globalBtn = e.target.closest('.btn-ks-global-toggle')
      if (globalBtn) {
        var nextActive = globalBtn.dataset.nextActive === 'true'
        var promptMsg = nextActive
          ? 'ACTIVATE global kill switch (*)? This immediately halts all router invocations.'
          : 'Deactivate global kill switch (*)?'
        if (!confirm(promptMsg)) return
        setKillSwitchState('*', nextActive, nextActive ? 'Global halt via admin UI' : 'Global resume via admin UI', globalBtn)
        return
      }

      var deactBtn = e.target.closest('.btn-ks-deactivate')
      if (deactBtn) {
        var scope = deactBtn.dataset.scope
        if (!confirm('Deactivate kill switch for ' + scope + '?')) return
        setKillSwitchState(scope, false, 'Deactivated via admin UI', deactBtn)
        return
      }
    })

    document.getElementById('panel-kill-switch').addEventListener('change', function(e) {
      if (e.target && e.target.id === 'ks-include-inactive') {
        ksIncludeInactive = Boolean(e.target.checked)
        loadKillSwitch()
      }
    })

    document.getElementById('panel-kill-switch').addEventListener('submit', function(e) {
      if (!e.target || e.target.id !== 'ks-form') return
      e.preventDefault()
      var scope = (document.getElementById('ks-scope').value || '').trim()
      var reason = (document.getElementById('ks-reason').value || '').trim()
      var active = document.getElementById('ks-active').value === 'true'
      if (!scope) return
      if (!confirm((active ? 'Activate' : 'Deactivate') + ' kill switch for ' + scope + '?')) return
      setKillSwitchState(scope, active, reason || null, e.target.querySelector('.btn-ks-submit'))
    })

    // ─── Janitor Tab ─────────────────────────────────────────────────────────

    var janitorProposalStatus = 'pending'

    async function loadJanitor() {
      var el = document.getElementById('janitor-content')
      el.innerHTML = '<div class="empty-state">Loading janitor data...</div>'
      var results = await Promise.all([
        apiFetch('/admin/janitor/proposals?status=' + encodeURIComponent(janitorProposalStatus) + '&limit=50'),
        apiFetch('/admin/janitor/batches?limit=50'),
      ])
      var propRes = results[0]
      var batchRes = results[1]
      if (!propRes || !batchRes) return

      var propData = propRes.ok ? await propRes.json() : { error: (await propRes.json().catch(function() { return {} })).error || 'Failed to load proposals' }
      var batchData = batchRes.ok ? await batchRes.json() : { error: (await batchRes.json().catch(function() { return {} })).error || 'Failed to load batches' }

      var html = '<div class="ops-header">'
        + '<h2>Catalog Janitor &mdash; Proposals &amp; Undo Batches</h2>'
        + '<div class="ops-controls">'
        + '<select id="janitor-proposal-status" class="ops-select" aria-label="Proposal status">'
        + '<option value="pending"' + (janitorProposalStatus === 'pending' ? ' selected' : '') + '>Pending proposals</option>'
        + '<option value="approved"' + (janitorProposalStatus === 'approved' ? ' selected' : '') + '>Approved proposals</option>'
        + '<option value="rejected"' + (janitorProposalStatus === 'rejected' ? ' selected' : '') + '>Rejected proposals</option>'
        + '<option value="all"' + (janitorProposalStatus === 'all' ? ' selected' : '') + '>All proposals</option>'
        + '</select>'
        + '<button class="btn-ops-refresh" data-refresh="janitor">Refresh</button>'
        + '</div></div>'

      // Section A: Proposals
      html += '<h3 class="ops-section-title">Proposals (' + escHtml(propData.total != null ? propData.total : 0) + ')</h3>'
      if (propData.error) {
        html += '<div class="ops-banner error">' + escHtml(propData.error) + '</div>'
      } else if (!propData.proposals || propData.proposals.length === 0) {
        html += '<div class="empty-state" style="padding:24px">No ' + escHtml(janitorProposalStatus) + ' janitor proposals.</div>'
      } else {
        html += '<table class="admin-table"><thead><tr>'
          + '<th scope="col">Action</th><th scope="col">Service ID</th><th scope="col">Confidence</th><th scope="col">Reason</th><th scope="col">Status</th><th scope="col">Created</th><th scope="col">Actions</th>'
          + '</tr></thead><tbody>'
        for (var i = 0; i < propData.proposals.length; i++) {
          var p = propData.proposals[i]
          var pBadge = p.status === 'approved' ? 'active' : p.status === 'pending' ? 'pending' : 'rejected'
          html += '<tr>'
            + '<td class="ops-mono">' + escHtml(p.action) + '</td>'
            + '<td class="ops-mono">' + escHtml(p.service_id) + '</td>'
            + '<td>' + (typeof p.confidence === 'number' ? p.confidence.toFixed(2) : escHtml(p.confidence)) + '</td>'
            + '<td>' + escHtml(p.reason || '\u2014') + '</td>'
            + '<td><span class="status-badge ' + pBadge + '">' + escHtml(p.status) + '</span></td>'
            + '<td style="white-space:nowrap">' + fmtOpsDate(p.created_at) + '</td>'
            + '<td style="white-space:nowrap">'
          if (p.status === 'pending') {
            html += '<button class="btn-janitor-approve" data-proposal-id="' + escHtml(p.id) + '" data-action="' + escHtml(p.action) + '" style="margin-right:6px">Approve</button>'
              + '<button class="btn-janitor-reject" data-proposal-id="' + escHtml(p.id) + '" data-action="' + escHtml(p.action) + '">Reject</button>'
          } else {
            html += '\u2014'
          }
          html += '</td></tr>'
        }
        html += '</tbody></table>'
      }

      // Section B: Undo Batches
      html += '<h3 class="ops-section-title">Undo Batches (' + escHtml(batchData.total != null ? batchData.total : 0) + ')</h3>'
      if (batchData.error) {
        html += '<div class="ops-banner error">' + escHtml(batchData.error) + '</div>'
      } else if (!batchData.batches || batchData.batches.length === 0) {
        html += '<div class="empty-state" style="padding:24px">No undo batches recorded yet.</div>'
      } else {
        html += '<table class="admin-table"><thead><tr>'
          + '<th scope="col">Batch ID</th><th scope="col">State</th><th scope="col">Kind / Mode</th><th scope="col">Mutations (svc / cap / edge)</th><th scope="col">Created</th><th scope="col">Timestamp</th><th scope="col">Actions</th>'
          + '</tr></thead><tbody>'
        for (var j = 0; j < batchData.batches.length; j++) {
          var b = batchData.batches[j]
          var bBadge = b.state === 'committed' ? 'active' : b.state === 'pending' ? 'pending' : b.state === 'aborted' ? 'rejected' : 'unknown'
          var mc = b.mutation_counts || {}
          var stateTs = b.rolled_back_at || b.aborted_at || b.committed_at || null
          html += '<tr>'
            + '<td class="ops-mono">' + escHtml(b.batch_id) + (b.abort_reason ? '<div style="color:var(--red);font-size:11px">' + escHtml(b.abort_reason) + '</div>' : '') + '</td>'
            + '<td><span class="status-badge ' + bBadge + '">' + escHtml(b.state) + '</span></td>'
            + '<td>' + escHtml(b.kind || '\u2014') + ' / ' + escHtml(b.mode || '\u2014') + '</td>'
            + '<td class="ops-mono">' + escHtml(mc.services != null ? mc.services : 0) + ' / ' + escHtml(mc.endpoint_capabilities != null ? mc.endpoint_capabilities : 0) + ' / ' + escHtml(mc.fallback_edges != null ? mc.fallback_edges : 0) + '</td>'
            + '<td style="white-space:nowrap">' + fmtOpsDate(b.created_at) + '</td>'
            + '<td style="white-space:nowrap">' + fmtOpsDate(stateTs) + '</td>'
            + '<td>' + (b.state === 'committed' ? '<button class="btn-janitor-rollback" data-batch-id="' + escHtml(b.batch_id) + '">Rollback</button>' : '\u2014') + '</td>'
            + '</tr>'
        }
        html += '</tbody></table>'
      }

      el.innerHTML = html
    }

    async function handleJanitorAction(path, confirmMsg, okMsg, btn) {
      if (!confirm(confirmMsg)) return
      btn.disabled = true
      var res = await apiFetch(path, { method: 'POST' })
      if (!res) { btn.disabled = false; return }
      var body = await res.json().catch(function() { return {} })
      if (res.ok) {
        toast(okMsg, true)
        loadJanitor()
      } else {
        toast(body.error || 'Action failed', false)
        btn.disabled = false
      }
    }

    document.getElementById('panel-janitor').addEventListener('click', function(e) {
      var refreshBtn = e.target.closest('.btn-ops-refresh')
      if (refreshBtn) { loadJanitor(); return }

      var approveBtn = e.target.closest('.btn-janitor-approve')
      if (approveBtn) {
        var id = approveBtn.dataset.proposalId
        handleJanitorAction(
          '/admin/janitor/proposals/' + encodeURIComponent(id) + '/approve',
          'Approve janitor proposal (' + approveBtn.dataset.action + ')?',
          'Janitor proposal approved',
          approveBtn
        )
        return
      }

      var rejectBtn = e.target.closest('.btn-janitor-reject')
      if (rejectBtn) {
        var rejId = rejectBtn.dataset.proposalId
        handleJanitorAction(
          '/admin/janitor/proposals/' + encodeURIComponent(rejId) + '/reject',
          'Reject janitor proposal (' + rejectBtn.dataset.action + ')?',
          'Janitor proposal rejected',
          rejectBtn
        )
        return
      }

      var rbBtn = e.target.closest('.btn-janitor-rollback')
      if (rbBtn) {
        var batchId = rbBtn.dataset.batchId
        handleJanitorAction(
          '/admin/janitor/rollback/' + encodeURIComponent(batchId),
          'Roll back janitor batch ' + batchId + '?',
          'Janitor batch rolled back',
          rbBtn
        )
        return
      }
    })

    document.getElementById('panel-janitor').addEventListener('change', function(e) {
      if (e.target && e.target.id === 'janitor-proposal-status') {
        janitorProposalStatus = e.target.value || 'pending'
        loadJanitor()
      }
    })

    // ─── Auth ────────────────────────────────────────────────────────────────

    document.getElementById('auth-form').addEventListener('submit', async function(e) {
      e.preventDefault()
      var secret = document.getElementById('secret-input').value.trim()
      if (!secret) return
      setSecret(secret)
      var res = await apiFetch('/admin/pending')
      if (!res) {
        document.getElementById('auth-error').textContent = 'Invalid secret'
        document.getElementById('auth-error').style.display = ''
        return
      }
      document.getElementById('auth-error').style.display = 'none'
      showDashboard()
      loadPending()
    })

    document.getElementById('logout-btn').addEventListener('click', logout)

    // Auto-login if secret in sessionStorage
    if (getSecret()) {
      showDashboard()
      loadPending()
    }
    </script>
  `)
}
