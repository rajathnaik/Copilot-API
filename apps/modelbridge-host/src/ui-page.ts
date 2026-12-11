export function renderHostPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ModelBridge Host</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0e1116;
      --card: #161b22;
      --card-2: #1c222b;
      --border: #2a313c;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --green: #22c55e;
      --amber: #f59e0b;
      --red: #ef4444;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      font-family: var(--sans);
      font-size: 13px;
      line-height: 1.45;
      background: var(--bg);
      color: var(--text);
    }
    .wrap { max-width: 440px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
    .header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .brand { display: flex; align-items: center; gap: 8px; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--muted); flex: none; }
    .dot.sharing { background: var(--green); box-shadow: 0 0 8px rgba(34,197,94,.6); }
    .dot.reconnecting { background: var(--amber); }
    .dot.error { background: var(--red); }
    .dot.ready { background: var(--accent); }
    h1 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
    .version { color: var(--muted); font-size: 11px; }
    .pill {
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--muted);
    }
    .pill.sharing { color: #86efac; border-color: rgba(34,197,94,.35); background: rgba(34,197,94,.12); }
    .pill.reconnecting { color: #fde68a; border-color: rgba(245,158,11,.35); background: rgba(245,158,11,.12); }
    .pill.error { color: #fca5a5; border-color: rgba(239,68,68,.35); background: rgba(239,68,68,.12); }
    .pill.ready { color: #93c5fd; border-color: rgba(59,130,246,.35); background: rgba(59,130,246,.12); }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .card-title {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .row { display: flex; align-items: center; gap: 6px; }
    .between { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .field { display: flex; flex-direction: column; gap: 4px; }
    .field label { font-size: 11px; color: var(--muted); }
    .mono-box {
      flex: 1;
      min-width: 0;
      font-family: var(--mono);
      font-size: 12px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 9px;
      color: var(--text);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      user-select: all;
    }
    .mono-box.placeholder { color: var(--muted); user-select: none; }
    button {
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--card-2);
      color: var(--text);
      padding: 6px 10px;
      cursor: pointer;
      white-space: nowrap;
      transition: background .12s, border-color .12s, opacity .12s;
    }
    button:hover:not(:disabled) { background: #262e3a; border-color: #3d4654; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
    button.danger { background: rgba(239,68,68,.14); border-color: rgba(239,68,68,.35); color: #fca5a5; }
    button.danger:hover:not(:disabled) { background: rgba(239,68,68,.24); }
    button.full { width: 100%; padding: 9px 12px; font-weight: 600; font-size: 13px; }
    button.copied { background: rgba(34,197,94,.2); border-color: rgba(34,197,94,.45); color: #86efac; }
    .banner {
      padding: 8px 10px;
      border-radius: 7px;
      font-size: 12px;
      border: 1px solid var(--border);
      background: var(--bg);
    }
    .banner.error { border-color: rgba(239,68,68,.4); background: rgba(239,68,68,.1); color: #fca5a5; }
    .banner.info { border-color: rgba(59,130,246,.4); background: rgba(59,130,246,.1); color: #bfdbfe; }
    .device-code {
      font-family: var(--mono);
      font-size: 18px;
      font-weight: 700;
      letter-spacing: 0.12em;
      color: #fff;
      text-align: center;
      padding: 8px;
      background: var(--bg);
      border: 1px dashed var(--accent);
      border-radius: 6px;
      user-select: all;
    }
    .muted { color: var(--muted); font-size: 12px; }
    .small { font-size: 11px; color: var(--muted); }
    .toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .toggle-row label { display: flex; flex-direction: column; gap: 1px; cursor: pointer; }
    .toggle-row input[type="checkbox"] { width: 16px; height: 16px; accent-color: var(--accent); cursor: pointer; }
    select, input[type="number"] {
      font-family: inherit;
      font-size: 12px;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 5px 8px;
    }
    details { border-top: 1px solid var(--border); padding-top: 8px; }
    summary { cursor: pointer; font-size: 12px; color: var(--muted); user-select: none; }
    .model-list {
      margin-top: 8px;
      max-height: 180px;
      overflow: auto;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .model-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 4px 7px;
      border-radius: 5px;
      background: var(--bg);
      font-size: 12px;
    }
    .model-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .tag {
      font-family: var(--mono);
      font-size: 10px;
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--card-2);
      color: var(--muted);
      border: 1px solid var(--border);
      flex: none;
    }
    .tag.ok { color: #86efac; border-color: rgba(34,197,94,.3); }
    .tag.near { color: #fde68a; border-color: rgba(245,158,11,.35); }
    .tag.over { color: #fca5a5; border-color: rgba(239,68,68,.35); }
    .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
    .stat {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 8px;
    }
    .stat-val { font-size: 15px; font-weight: 600; font-family: var(--mono); }
    .stat-lbl { font-size: 10px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .bar { height: 6px; border-radius: 999px; background: var(--bg); overflow: hidden; border: 1px solid var(--border); }
    .bar-fill { height: 100%; background: var(--accent); transition: width .2s; }
    .bar-fill.warn { background: var(--amber); }
    .bar-fill.over { background: var(--red); }
    .footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 2px; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header">
      <div class="brand">
        <span id="statusDot" class="dot"></span>
        <div>
          <h1>ModelBridge Host</h1>
          <div id="versionText" class="version">Loading…</div>
        </div>
      </div>
      <span id="statusPill" class="pill">Starting</span>
    </div>

    <div id="globalError" class="banner error hidden"></div>

    <div id="updateBanner" class="banner info hidden" style="display:flex;flex-direction:column;gap:8px">
      <div class="between">
        <span id="updateBannerText" style="font-weight:600"></span>
        <span id="updateBannerPct" class="small"></span>
      </div>
      <div id="updateProgressWrap" class="bar hidden"><div id="updateProgressBar" class="bar-fill" style="width:0%"></div></div>
      <div class="row">
        <button id="installUpdateBtn" class="primary" style="flex:1">Update &amp; Restart</button>
        <button id="openReleaseBtn">Release Notes</button>
      </div>
    </div>

    <!-- Sharing & Client Credentials -->
    <div class="card">
      <div class="card-title">
        <span>Client Connection</span>
        <span id="portBadge" class="small"></span>
      </div>

      <button id="toggleShareBtn" class="primary full">Start Sharing</button>

      <div class="field">
        <label>Dev Tunnel URL (paste into client)</label>
        <div class="row">
          <div id="tunnelUrlBox" class="mono-box placeholder">Not sharing yet</div>
          <button id="copyUrlBtn" disabled>Copy</button>
        </div>
      </div>

      <div class="field">
        <label>Client API Key (Bearer token)</label>
        <div class="row">
          <div id="apiKeyBox" class="mono-box">••••••••</div>
          <button id="revealKeyBtn">Show</button>
          <button id="copyKeyBtn">Copy</button>
          <button id="rotateKeyBtn" title="Generate a new API key immediately without dropping the tunnel">Rotate</button>
        </div>
      </div>

      <div class="row">
        <button id="copyBothBtn" style="flex:1" disabled>Copy URL + API Key</button>
        <button id="checkTunnelBtn" class="hidden">Check Tunnel</button>
      </div>

      <div id="healthLine" class="small hidden"></div>
    </div>

    <!-- Accounts -->
    <div class="card">
      <div class="card-title">
        <span>Accounts</span>
        <span id="modelSummary" class="small"></span>
      </div>

      <div class="between">
        <div>
          <div style="font-weight:600">GitHub Copilot</div>
          <div id="copilotStatus" class="muted">Not signed in</div>
        </div>
        <div class="row">
          <button id="refreshModelsBtn" class="hidden">Refresh</button>
          <button id="copilotActionBtn" class="primary">Sign In</button>
        </div>
      </div>

      <div id="copilotDeviceBox" class="banner info hidden">
        <div class="small" style="color:#bfdbfe;margin-bottom:6px">Enter this code at github.com/login/device:</div>
        <div id="copilotCode" class="device-code"></div>
        <div class="row" style="margin-top:8px">
          <button id="copyCopilotCodeBtn" style="flex:1">Copy Code</button>
          <button id="openCopilotUrlBtn" class="primary" style="flex:1">Open GitHub</button>
          <button id="cancelCopilotBtn">Cancel</button>
        </div>
      </div>

      <div style="border-top:1px solid var(--border);padding-top:10px" class="between">
        <div>
          <div style="font-weight:600">Microsoft Dev Tunnels</div>
          <div id="tunnelUserStatus" class="muted">Checking…</div>
        </div>
        <div class="row" id="tunnelAuthActions">
          <button id="tunnelGhBtn">GitHub</button>
          <button id="tunnelMsBtn">Microsoft</button>
          <button id="tunnelCheckUserBtn">Check</button>
        </div>
      </div>

      <div id="tunnelDeviceBox" class="banner info hidden">
        <div class="small" style="color:#bfdbfe;margin-bottom:6px">Enter this Dev Tunnels sign-in code:</div>
        <div id="tunnelCode" class="device-code"></div>
        <div class="row" style="margin-top:8px">
          <button id="copyTunnelCodeBtn" style="flex:1">Copy Code</button>
          <button id="openTunnelUrlBtn" class="primary" style="flex:1">Open Link</button>
          <button id="cancelTunnelBtn">Cancel</button>
        </div>
      </div>

      <details id="modelsDetails" class="hidden">
        <summary id="modelsSummary">Shared Models (0)</summary>
        <label class="model-item">
          <span class="model-name">
            <input type="checkbox" id="shareAllModels" />
            Share all models, including newly discovered ones
          </span>
        </label>
        <div class="row hidden" id="modelSelectionActions">
          <button id="selectAllModelsBtn">Select all</button>
          <button id="clearModelsBtn">Clear</button>
        </div>
        <div id="modelList" class="model-list"></div>
      </details>
    </div>

    <!-- Usage & Limits -->
    <div class="card">
      <div class="card-title">
        <span>Usage &amp; Limits</span>
        <button id="clearUsageBtn" style="padding:2px 7px;font-size:11px">Reset</button>
      </div>

      <div id="quotaBlock" class="hidden" style="display:flex;flex-direction:column;gap:4px">
        <div class="between small">
          <span id="quotaLabel">Copilot premium quota</span>
          <span id="quotaValue"></span>
        </div>
        <div class="bar"><div id="quotaBar" class="bar-fill" style="width:0%"></div></div>
      </div>

      <div class="stats">
        <div class="stat">
          <div id="statTodayReq" class="stat-val">0</div>
          <div class="stat-lbl">Today Req</div>
        </div>
        <div class="stat">
          <div id="statMonthReq" class="stat-val">0</div>
          <div class="stat-lbl">30d Req</div>
        </div>
        <div class="stat">
          <div id="statMonthPrem" class="stat-val">0</div>
          <div class="stat-lbl">30d Prem</div>
        </div>
      </div>

      <div id="clientLimitsList" class="model-list" style="margin-top:0"></div>

      <div class="row">
        <input id="limitInput" type="number" min="0" step="1" placeholder="Monthly limit (none)" style="flex:1;min-width:0" />
        <select id="limitUnit">
          <option value="credits">Credits</option>
          <option value="premium-requests">Premium req</option>
        </select>
        <button id="saveLimitBtn">Save</button>
      </div>
    </div>

    <!-- Background & Startup -->
    <div class="card">
      <div class="card-title"><span>Background &amp; Startup</span></div>

      <div class="toggle-row">
        <label for="startupToggle">
          <span>Start with Windows</span>
          <span id="startupHint" class="small">Launches silently in the system tray</span>
        </label>
        <input id="startupToggle" type="checkbox" />
      </div>

      <div class="toggle-row">
        <label for="autoResumeToggle">
          <span>Auto-resume sharing on boot/wake</span>
          <span class="small">Re-opens the tunnel automatically if sharing was active</span>
        </label>
        <input id="autoResumeToggle" type="checkbox" />
      </div>

      <div class="toggle-row">
        <label for="autoReconnectToggle">
          <span>Auto-reconnect tunnel</span>
          <span class="small">Recovers after sleep or network changes</span>
        </label>
        <div class="row">
          <select id="checkMinutesSelect" title="Periodic relay check interval">
            <option value="0">On events</option>
            <option value="15">Every 15m</option>
            <option value="30">Every 30m</option>
            <option value="60">Every 60m</option>
          </select>
          <input id="autoReconnectToggle" type="checkbox" />
        </div>
      </div>

      <div class="toggle-row" style="border-top:1px solid var(--border);padding-top:8px">
        <label>
          <span>Updates</span>
          <span id="updateHint" class="small">Check GitHub Releases for newer builds</span>
        </label>
        <button id="checkUpdatesBtn">Check for Updates</button>
      </div>
    </div>

    <div class="footer">
      <span class="small">Closing this window keeps Host running in tray.</span>
      <button id="quitBtn" class="danger">Quit Host</button>
    </div>
  </div>

  <script>
    let currentState = null;
    let revealKey = false;
    let busy = false;
    let limitDirty = false;

    const $ = (id) => document.getElementById(id);

    async function api(path, body) {
      const res = await fetch(path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || ('Request failed (' + res.status + ')'));
      }
      return data;
    }

    function flashCopied(btn, originalText) {
      btn.textContent = 'Copied!';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = originalText;
        btn.classList.remove('copied');
      }, 1500);
    }

    async function copyText(text, btn, originalText) {
      try {
        await navigator.clipboard.writeText(text);
        flashCopied(btn, originalText);
      } catch {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
        flashCopied(btn, originalText);
      }
    }

    function showError(msg) {
      const box = $('globalError');
      if (msg) {
        box.textContent = msg;
        box.classList.remove('hidden');
      } else {
        box.textContent = '';
        box.classList.add('hidden');
      }
    }

    async function runAction(fn) {
      if (busy) return;
      busy = true;
      showError('');
      try {
        await fn();
      } catch (err) {
        showError(err && err.message ? err.message : String(err));
      } finally {
        busy = false;
        await poll();
      }
    }

    function render(s) {
      currentState = s;
      $('versionText').textContent = 'v' + s.version + ' · Copilot Host';

      const labels = {
        sharing: 'Sharing',
        reconnecting: 'Reconnecting',
        ready: 'Ready',
        setup: 'Setup Needed',
        error: 'Attention',
      };
      const dot = $('statusDot');
      dot.className = 'dot ' + s.stateSummary;
      const pill = $('statusPill');
      pill.className = 'pill ' + s.stateSummary;
      pill.textContent = labels[s.stateSummary] || s.stateSummary;

      const err = s.tunnel.error || s.tunnel.accountError || s.copilot.error;
      if (err && !$('globalError').textContent) showError(err);

      // Sharing button & URL
      const toggleBtn = $('toggleShareBtn');
      if (s.tunnel.starting) {
        toggleBtn.textContent = s.tunnel.running ? 'Stopping…' : 'Starting Tunnel…';
        toggleBtn.disabled = true;
        toggleBtn.className = 'primary full';
      } else if (s.tunnel.running) {
        toggleBtn.textContent = 'Stop Sharing';
        toggleBtn.disabled = false;
        toggleBtn.className = 'danger full';
      } else {
        toggleBtn.textContent = 'Start Sharing';
        toggleBtn.disabled = !s.copilot.signedIn || !s.tunnel.user;
        toggleBtn.className = 'primary full';
      }

      $('portBadge').textContent = s.tunnel.port ? ('127.0.0.1:' + s.tunnel.port) : '';

      const urlBox = $('tunnelUrlBox');
      if (s.tunnel.url) {
        urlBox.textContent = s.tunnel.url;
        urlBox.classList.remove('placeholder');
        $('copyUrlBtn').disabled = false;
        $('copyBothBtn').disabled = false;
        $('checkTunnelBtn').classList.remove('hidden');
      } else {
        urlBox.textContent = s.tunnel.starting ? 'Starting Microsoft Dev Tunnel…' : 'Not sharing yet';
        urlBox.classList.add('placeholder');
        $('copyUrlBtn').disabled = true;
        $('copyBothBtn').disabled = true;
        $('checkTunnelBtn').classList.add('hidden');
      }

      $('apiKeyBox').textContent = revealKey ? s.apiKey.value : s.apiKey.masked;
      $('revealKeyBtn').textContent = revealKey ? 'Hide' : 'Show';

      const healthLine = $('healthLine');
      if (s.tunnel.running || s.tunnel.health.message) {
        const parts = [];
        if (s.tunnel.health.phase !== 'idle') parts.push('Status: ' + s.tunnel.health.phase);
        else if (s.tunnel.health.connected === true) parts.push('Relay connected');
        else if (s.tunnel.health.connected === false) parts.push('Relay disconnected');
        if (s.tunnel.health.message) parts.push(s.tunnel.health.message);
        healthLine.textContent = parts.join(' · ') || 'Tunnel active';
        healthLine.classList.remove('hidden');
      } else {
        healthLine.classList.add('hidden');
      }

      // Copilot account
      if (s.copilot.signedIn) {
        $('copilotStatus').textContent = (s.copilot.account || 'Signed in') + ' · ' + s.copilot.modelCount + ' models shared';
        $('copilotActionBtn').textContent = 'Sign Out';
        $('copilotActionBtn').className = '';
        $('refreshModelsBtn').classList.remove('hidden');
        $('refreshModelsBtn').disabled = s.copilot.refreshing;
        $('refreshModelsBtn').textContent = s.copilot.refreshing ? 'Refreshing…' : 'Refresh';
      } else {
        $('copilotStatus').textContent = s.copilot.signingIn ? 'Waiting for GitHub sign-in…' : 'Not signed in';
        $('copilotActionBtn').textContent = s.copilot.signingIn ? 'Signing In…' : 'Sign In';
        $('copilotActionBtn').className = 'primary';
        $('copilotActionBtn').disabled = s.copilot.signingIn;
        $('refreshModelsBtn').classList.add('hidden');
      }

      if (s.copilot.login) {
        $('copilotCode').textContent = s.copilot.login.code;
        $('copilotDeviceBox').classList.remove('hidden');
      } else {
        $('copilotDeviceBox').classList.add('hidden');
      }

      // Dev Tunnels account
      if (s.tunnel.user) {
        $('tunnelUserStatus').textContent = s.tunnel.user.name + ' (' + s.tunnel.user.provider + ')';
      } else if (s.tunnel.checkingUser) {
        $('tunnelUserStatus').textContent = 'Checking sign-in…';
      } else if (s.tunnel.signingIn) {
        $('tunnelUserStatus').textContent = 'Waiting for Dev Tunnels sign-in…';
      } else {
        $('tunnelUserStatus').textContent = 'Not signed in';
      }
      $('tunnelGhBtn').disabled = s.tunnel.running || s.tunnel.signingIn;
      $('tunnelMsBtn').disabled = s.tunnel.running || s.tunnel.signingIn;
      $('tunnelCheckUserBtn').disabled = s.tunnel.checkingUser;

      if (s.tunnel.login) {
        $('tunnelCode').textContent = s.tunnel.login.code;
        $('tunnelDeviceBox').classList.remove('hidden');
      } else {
        $('tunnelDeviceBox').classList.add('hidden');
      }

      // Shared models list
      $('modelSummary').textContent = s.copilot.modelCount ? (s.copilot.modelCount + ' shared') : '';
      if (s.copilot.models.length) {
        $('modelsDetails').classList.remove('hidden');
        $('modelsSummary').textContent = 'Shared Models (' + s.copilot.modelCount + ' of ' + s.copilot.models.length + ')';
        $('shareAllModels').checked = s.copilot.sharesAllModels;
        $('modelSelectionActions').classList.toggle('hidden', s.copilot.sharesAllModels);
        const list = $('modelList');
        list.innerHTML = '';
        for (const m of s.copilot.models) {
          const el = document.createElement('label');
          el.className = 'model-item';
          const name = document.createElement('span');
          name.className = 'model-name';
          const box = document.createElement('input');
          box.type = 'checkbox';
          box.checked = m.shared;
          box.disabled = s.copilot.sharesAllModels;
          box.onchange = () => {
            const ids = s.copilot.models
              .filter((x) => (x.modelId === m.modelId ? box.checked : x.shared))
              .map((x) => x.modelId);
            runAction(() => api('/api/models/shared', { modelIds: ids }));
          };
          name.append(box, ' ' + m.name);
          name.title = m.modelId;
          const mult = document.createElement('span');
          mult.className = 'tag';
          mult.textContent = m.premiumMultiplier !== undefined ? (m.premiumMultiplier + 'x') : m.protocol;
          el.append(name, mult);
          list.append(el);
        }
      } else {
        $('modelsDetails').classList.add('hidden');
      }

      // Quota & Usage
      const quota = s.copilot.quota && s.copilot.quota.premium;
      if (quota && quota.entitlement !== null && quota.remaining !== null) {
        $('quotaBlock').classList.remove('hidden');
        const used = Math.max(0, quota.entitlement - quota.remaining);
        const pct = quota.entitlement > 0 ? Math.min(100, Math.round((used / quota.entitlement) * 100)) : 0;
        $('quotaLabel').textContent = 'Copilot quota' + (s.copilot.quota.resetDate ? (' · resets ' + s.copilot.quota.resetDate) : '');
        $('quotaValue').textContent = quota.unlimited ? 'Unlimited' : (quota.remaining + ' / ' + quota.entitlement + ' left');
        const bar = $('quotaBar');
        bar.style.width = pct + '%';
        bar.className = 'bar-fill' + (pct >= 100 ? ' over' : pct >= 80 ? ' warn' : '');
      } else {
        $('quotaBlock').classList.add('hidden');
      }

      $('statTodayReq').textContent = String(s.usage.today.requests);
      $('statMonthReq').textContent = String(s.usage.thirtyDays.requests);
      $('statMonthPrem').textContent = String(s.usage.thirtyDays.premiumRequests);

      const clientList = $('clientLimitsList');
      clientList.innerHTML = '';
      for (const c of s.usage.month) {
        const el = document.createElement('div');
        el.className = 'model-item';
        const left = document.createElement('span');
        left.className = 'model-name';
        left.textContent = c.client + ' (' + c.requests + ' req)';
        const right = document.createElement('span');
        right.className = 'tag ' + (c.state === 'none' ? '' : c.state);
        right.textContent = c.limit !== null ? (Math.round(c.used * 100) / 100 + ' / ' + c.limit) : (Math.round(c.used * 100) / 100 + ' used');
        el.append(left, right);
        clientList.append(el);
      }

      if (!limitDirty) {
        $('limitInput').value = s.usage.limits.defaultMonthly === null ? '' : String(s.usage.limits.defaultMonthly);
        $('limitUnit').value = s.usage.limits.unit || 'credits';
      }

      // Settings
      $('startupToggle').checked = s.settings.startup.enabled;
      $('startupToggle').disabled = !s.settings.startup.supported;
      $('startupHint').textContent = s.settings.startup.reason || 'Launches silently in the system tray';
      $('autoResumeToggle').checked = s.settings.autoResumeSharing;
      $('autoReconnectToggle').checked = s.settings.autoReconnect;
      $('checkMinutesSelect').value = String(s.settings.checkMinutes);
      $('checkMinutesSelect').disabled = !s.settings.autoReconnect;

      // Updates
      const u = s.updates;
      if (u) {
        const checkBtn = $('checkUpdatesBtn');
        const busyUpdate = u.phase === 'checking' || u.phase === 'downloading' || u.phase === 'installing';
        checkBtn.disabled = busyUpdate;
        checkBtn.textContent = u.phase === 'checking' ? 'Checking…' : 'Check for Updates';

        if (u.phase === 'checking') {
          $('updateHint').textContent = 'Checking GitHub Releases…';
        } else if (u.phase === 'current') {
          $('updateHint').textContent = 'Up to date (v' + u.current + ')';
        } else if (u.phase === 'available' && u.latest) {
          $('updateHint').textContent = 'v' + u.latest.version + ' available';
        } else if (u.phase === 'downloading') {
          $('updateHint').textContent = 'Downloading update…';
        } else if (u.phase === 'installing') {
          $('updateHint').textContent = 'Installing & restarting…';
        } else if (u.phase === 'error') {
          $('updateHint').textContent = u.error || 'Update check failed';
        } else {
          $('updateHint').textContent = 'Check GitHub Releases for newer builds';
        }

        const banner = $('updateBanner');
        const showBanner = Boolean(u.latest && (u.phase === 'available' || u.phase === 'downloading' || u.phase === 'installing'));
        if (showBanner && u.latest) {
          banner.classList.remove('hidden');
          const pct = u.progress !== null ? Math.round(u.progress * 100) : null;
          if (u.phase === 'downloading') {
            $('updateBannerText').textContent = 'Downloading v' + u.latest.version + '…';
            $('updateBannerPct').textContent = pct !== null ? (pct + '%') : '';
            $('updateProgressWrap').classList.remove('hidden');
            $('updateProgressBar').style.width = (pct !== null ? pct : 15) + '%';
          } else if (u.phase === 'installing') {
            $('updateBannerText').textContent = 'Applying v' + u.latest.version + ' & restarting…';
            $('updateBannerPct').textContent = '100%';
            $('updateProgressWrap').classList.remove('hidden');
            $('updateProgressBar').style.width = '100%';
          } else {
            $('updateBannerText').textContent = 'ModelBridge Host v' + u.latest.version + ' is available';
            $('updateBannerPct').textContent = 'Current v' + u.current;
            $('updateProgressWrap').classList.add('hidden');
          }
          const installBtn = $('installUpdateBtn');
          if (u.canAutoUpdate) {
            installBtn.classList.remove('hidden');
            installBtn.disabled = u.phase !== 'available';
            installBtn.textContent = u.phase === 'downloading' ? 'Downloading…' : u.phase === 'installing' ? 'Restarting…' : 'Update & Restart';
          } else {
            installBtn.classList.add('hidden');
          }
        } else {
          banner.classList.add('hidden');
        }
      }
    }

    async function poll() {
      try {
        const data = await api('/api/state');
        render(data.state);
      } catch {
        // Ignore transient poll errors while quitting.
      }
    }

    $('toggleShareBtn').onclick = () => runAction(async () => {
      if (currentState && currentState.tunnel.running) await api('/api/sharing/stop', {});
      else await api('/api/sharing/start', {});
    });
    $('copyUrlBtn').onclick = () => {
      if (currentState && currentState.tunnel.url) copyText(currentState.tunnel.url, $('copyUrlBtn'), 'Copy');
    };
    $('revealKeyBtn').onclick = () => {
      revealKey = !revealKey;
      if (currentState) render(currentState);
    };
    $('copyKeyBtn').onclick = () => {
      if (currentState) copyText(currentState.apiKey.value, $('copyKeyBtn'), 'Copy');
    };
    $('copyBothBtn').onclick = () => {
      if (currentState && currentState.tunnel.url) {
        const text = 'URL: ' + currentState.tunnel.url + '\\nAPI Key: ' + currentState.apiKey.value;
        copyText(text, $('copyBothBtn'), 'Copy URL + API Key');
      }
    };
    $('rotateKeyBtn').onclick = () => runAction(async () => {
      if (!confirm('Generate a new API key? Existing clients will need the new key, while the tunnel URL stays active.')) return;
      await api('/api/key/rotate', {});
    });
    $('checkTunnelBtn').onclick = () => runAction(() => api('/api/tunnel/check', {}));

    $('copilotActionBtn').onclick = () => runAction(async () => {
      if (currentState && currentState.copilot.signedIn) {
        if (!confirm('Sign out of GitHub Copilot and stop sharing?')) return;
        await api('/api/copilot/signout', {});
      } else {
        await api('/api/copilot/signin', {});
      }
    });
    $('refreshModelsBtn').onclick = () => runAction(() => api('/api/copilot/refresh', {}));
    $('shareAllModels').onchange = (event) => {
      const models = currentState ? currentState.copilot.models : [];
      const ids = event.target.checked ? null : models.map((m) => m.modelId);
      runAction(() => api('/api/models/shared', { modelIds: ids }));
    };
    $('selectAllModelsBtn').onclick = () => runAction(() => api('/api/models/shared', {
      modelIds: (currentState ? currentState.copilot.models : []).map((m) => m.modelId),
    }));
    $('clearModelsBtn').onclick = () => {
      if (!confirm('Stop sharing every model? Clients will see an empty list.')) return;
      runAction(() => api('/api/models/shared', { modelIds: [] }));
    };
    $('copyCopilotCodeBtn').onclick = () => {
      if (currentState && currentState.copilot.login) copyText(currentState.copilot.login.code, $('copyCopilotCodeBtn'), 'Copy Code');
    };
    $('openCopilotUrlBtn').onclick = () => {
      if (currentState && currentState.copilot.login) void api('/api/open-url', { url: currentState.copilot.login.url });
    };
    $('cancelCopilotBtn').onclick = () => runAction(() => api('/api/copilot/cancel', {}));

    $('tunnelGhBtn').onclick = () => runAction(() => api('/api/tunnel/signin', { provider: 'github' }));
    $('tunnelMsBtn').onclick = () => runAction(() => api('/api/tunnel/signin', { provider: 'microsoft' }));
    $('tunnelCheckUserBtn').onclick = () => runAction(() => api('/api/tunnel/refresh-user', {}));
    $('copyTunnelCodeBtn').onclick = () => {
      if (currentState && currentState.tunnel.login) copyText(currentState.tunnel.login.code, $('copyTunnelCodeBtn'), 'Copy Code');
    };
    $('openTunnelUrlBtn').onclick = () => {
      if (currentState && currentState.tunnel.login) void api('/api/open-url', { url: currentState.tunnel.login.url });
    };
    $('cancelTunnelBtn').onclick = () => runAction(() => api('/api/tunnel/cancel', {}));

    $('limitInput').oninput = () => { limitDirty = true; };
    $('limitUnit').onchange = () => { limitDirty = true; };
    $('saveLimitBtn').onclick = () => runAction(async () => {
      const raw = $('limitInput').value.trim();
      const defaultMonthly = raw === '' ? null : Number(raw);
      if (defaultMonthly !== null && (!Number.isFinite(defaultMonthly) || defaultMonthly < 0)) {
        throw new Error('Enter a valid non-negative monthly limit, or leave empty for no limit.');
      }
      await api('/api/limits', { defaultMonthly, unit: $('limitUnit').value });
      limitDirty = false;
    });
    $('clearUsageBtn').onclick = () => runAction(async () => {
      if (!confirm('Clear recorded usage history?')) return;
      await api('/api/usage/clear', {});
    });

    $('startupToggle').onchange = () => runAction(() => api('/api/settings', { startWithWindows: $('startupToggle').checked }));
    $('autoResumeToggle').onchange = () => runAction(() => api('/api/settings', { autoResumeSharing: $('autoResumeToggle').checked }));
    $('autoReconnectToggle').onchange = () => runAction(() => api('/api/settings', { autoReconnect: $('autoReconnectToggle').checked }));
    $('checkMinutesSelect').onchange = () => runAction(() => api('/api/settings', { checkMinutes: Number($('checkMinutesSelect').value) }));
    $('checkUpdatesBtn').onclick = () => runAction(() => api('/api/updates/check', {}));
    $('installUpdateBtn').onclick = () => runAction(() => api('/api/updates/install', {}));
    $('openReleaseBtn').onclick = () => {
      if (currentState && currentState.updates && currentState.updates.latest) {
        void api('/api/open-url', { url: currentState.updates.latest.pageUrl });
      }
    };

    $('quitBtn').onclick = () => runAction(async () => {
      if (!confirm('Quit ModelBridge Host? Remote clients will lose access until you start it again.')) return;
      await api('/api/quit', {});
      window.close();
    });

    void poll();
    setInterval(poll, 2000);
  </script>
</body>
</html>`
}
