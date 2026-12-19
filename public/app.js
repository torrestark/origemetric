"use strict";
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

// Limpa qualquer token legado em localStorage: sessões agora usam cookie HttpOnly + anti-CSRF.
try { localStorage.removeItem("tracker_session"); } catch {}

const state = {
  lang: (localStorage.getItem("tracker_lang") === "en" ? "en" : "pt-BR"),
  mode: "login", // login | register | forgot | reset
  activeView: "overview",
  viewMode: "net", // net | gross
  orderStatusFilter: "all",
  user: null,
  dashboards: [],
  dashboardId: null,
  summary: null,
  orders: [],
  diagnostics: null,
  webhooksData: null,
  integrationsData: null,
  utmPresets: null,
  autoRefreshTimer: null,
  wizardHidden: localStorage.getItem("tracker_hide_wizard") === "1",
};

function t(key) {
  const dict = window.TRACKER_I18N?.[state.lang] || window.TRACKER_I18N?.["pt-BR"] || {};
  return dict[key] ?? key;
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

function activeCurrency() {
  const dash = state.dashboards.find((d) => d.id === state.dashboardId);
  return dash?.currency || "BRL";
}

function money(cents) {
  if (cents === null || cents === undefined || Number.isNaN(Number(cents))) return "—";
  return (Number(cents) / 100).toLocaleString(state.lang, {
    style: "currency",
    currency: activeCurrency(),
  });
}

function num(v, suffix = "") {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "—";
  return Number(v).toLocaleString(state.lang, { maximumFractionDigits: 2 }) + suffix;
}

function pct(ratio) {
  if (ratio === null || ratio === undefined || Number.isNaN(Number(ratio))) return "—";
  return (Number(ratio) * 100).toLocaleString(state.lang, { maximumFractionDigits: 2 }) + "%";
}

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(state.lang, { dateStyle: "short", timeStyle: "short" });
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "Tracker",
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

// ---------- Internacionalização ----------
function applyLanguage(lang) {
  state.lang = lang === "en" ? "en" : "pt-BR";
  try { localStorage.setItem("tracker_lang", state.lang); } catch {}
  document.documentElement.lang = state.lang;
  $("#lang-pt").classList.toggle("active", state.lang === "pt-BR");
  $("#lang-en").classList.toggle("active", state.lang === "en");
  $$("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    if (key) el.textContent = t(key);
  });
  $$("[data-i18n-placeholder]").forEach((el) => {
    const key = el.getAttribute("data-i18n-placeholder");
    if (key) el.setAttribute("placeholder", t(key));
  });
  setAuthMode(state.mode);
  const logoutBtn = $("#logout-btn");
  if (logoutBtn) logoutBtn.textContent = t("btnLogout");
  if (state.lastUpdatedDate) {
    $("#last-updated-label").textContent = `${t("updatedAt")} ${state.lastUpdatedDate.toLocaleTimeString(state.lang)}`;
  }
  if (state.user && state.summary) {
    renderOverview();
    renderCampaignsFull();
    renderOrdersTable();
    updateWebhookPreview();
  }
}

$("#lang-pt").addEventListener("click", () => applyLanguage("pt-BR"));
$("#lang-en").addEventListener("click", () => applyLanguage("en"));

// ---------- Autenticação & Recuperação de Senha ----------
function setAuthMode(mode) {
  state.mode = mode;
  $("#tab-login").classList.toggle("active", mode === "login");
  $("#tab-register").classList.toggle("active", mode === "register");
  $("#tab-forgot").classList.toggle("active", mode === "forgot" || mode === "reset");

  $("#name-field").classList.toggle("hidden", mode !== "register");
  $("#account-field").classList.toggle("hidden", mode !== "register");
  $("#email-field").classList.toggle("hidden", mode === "reset");
  $("#password-field").classList.toggle("hidden", mode === "forgot" || mode === "reset");
  $("#reset-token-group").classList.toggle("hidden", mode !== "reset");
  $("#toggle-reset-box").classList.toggle("hidden", mode !== "forgot");

  const passwordInput = $("#password-field input");
  passwordInput.required = mode === "login" || mode === "register";
  $("#email-field input").required = mode !== "reset";

  if (mode === "login") $("#auth-submit").textContent = t("btnLogin");
  else if (mode === "register") $("#auth-submit").textContent = t("btnRegister");
  else if (mode === "forgot") $("#auth-submit").textContent = t("btnSendReset");
  else $("#auth-submit").textContent = t("btnApplyReset");
}

$("#tab-login").addEventListener("click", () => { $("#auth-error").textContent = ""; $("#auth-info").textContent = ""; setAuthMode("login"); });
$("#tab-register").addEventListener("click", () => { $("#auth-error").textContent = ""; $("#auth-info").textContent = ""; setAuthMode("register"); });
$("#tab-forgot").addEventListener("click", () => { $("#auth-error").textContent = ""; $("#auth-info").textContent = ""; setAuthMode("forgot"); });
$("#btn-have-token").addEventListener("click", () => setAuthMode("reset"));

$("#auth-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  $("#auth-error").textContent = "";
  $("#auth-info").textContent = "";
  const fd = new FormData(ev.target);
  try {
    if (state.mode === "login" || state.mode === "register") {
      await api(state.mode === "login" ? "/api/auth/login" : "/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          name: fd.get("name"),
          account_name: fd.get("account_name"),
          email: fd.get("email"),
          password: fd.get("password"),
        }),
      });
      await boot();
    } else if (state.mode === "forgot") {
      const res = await api("/api/auth/forgot-password", {
        method: "POST",
        body: JSON.stringify({ email: fd.get("email") }),
      });
      $("#auth-info").textContent = res.message;
      setAuthMode("reset");
    } else if (state.mode === "reset") {
      await api("/api/auth/reset-password", {
        method: "POST",
        body: JSON.stringify({
          token: fd.get("reset_token"),
          password: fd.get("new_password"),
        }),
      });
      $("#auth-info").textContent = state.lang === "en"
        ? "Password updated! You can now sign in."
        : "Senha redefinida com sucesso! Faça login com a nova senha.";
      setAuthMode("login");
    }
  } catch (e) {
    $("#auth-error").textContent = e.message;
  }
});

// ---------- Navegação de Abas ----------
function switchView(view) {
  state.activeView = view;
  $$(".nav-tab").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  $$(".view-pane").forEach((p) => p.classList.toggle("hidden", p.id !== `view-${view}`));
}

$$(".nav-tab").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
});

// ---------- Filtros de Período e Visão ----------
function setDatePreset(preset) {
  const now = new Date();
  const to = new Date(now);
  const from = new Date(now);
  if (preset === "yesterday") {
    from.setUTCDate(now.getUTCDate() - 1);
    to.setUTCDate(now.getUTCDate() - 1);
  } else if (preset === "7d") {
    from.setUTCDate(now.getUTCDate() - 6);
  } else if (preset === "30d") {
    from.setUTCDate(now.getUTCDate() - 29);
  } else if (preset === "90d") {
    from.setUTCDate(now.getUTCDate() - 89);
  }
  $("#from-date").value = from.toISOString().slice(0, 10);
  $("#to-date").value = to.toISOString().slice(0, 10);
  $$("#period-presets .pill").forEach((p) => p.classList.toggle("active", p.dataset.preset === preset));
}

$$("#period-presets .pill").forEach((btn) => {
  btn.addEventListener("click", () => {
    setDatePreset(btn.dataset.preset);
    refresh();
  });
});

$("#view-net-btn").addEventListener("click", () => {
  state.viewMode = "net";
  $("#view-net-btn").classList.add("active");
  $("#view-gross-btn").classList.remove("active");
  if (state.summary) { renderOverview(); renderCampaignsFull(); }
});
$("#view-gross-btn").addEventListener("click", () => {
  state.viewMode = "gross";
  $("#view-gross-btn").classList.add("active");
  $("#view-net-btn").classList.remove("active");
  if (state.summary) { renderOverview(); renderCampaignsFull(); }
});

// Auto-refresh inteligente (pausa quando a aba está em segundo plano para poupar cota Cloudflare Free)
$("#auto-refresh-select").addEventListener("change", (ev) => {
  if (state.autoRefreshTimer) clearInterval(state.autoRefreshTimer);
  state.autoRefreshTimer = null;
  const sec = Number(ev.target.value);
  if (sec > 0) {
    state.autoRefreshTimer = setInterval(() => {
      if (!document.hidden && state.dashboardId) refresh();
    }, sec * 1000);
  }
});

// ---------- Inicialização ----------
async function boot() {
  const urlParams = new URLSearchParams(location.search);
  const incomingReset = urlParams.get("reset_token");
  if (incomingReset) {
    setAuthMode("reset");
    const inp = $("#auth-form [name=reset_token]");
    if (inp) inp.value = incomingReset;
  }

  try {
    const me = await api("/api/me");
    state.user = me.user;
    state.dashboards = me.dashboards || [];
    $("#auth-view").classList.add("hidden");
    $("#app-view").classList.remove("hidden");

    const area = $("#session-area");
    area.replaceChildren();
    const userSpan = document.createElement("span");
    userSpan.className = "muted small";
    userSpan.textContent = me.user.email;
    const outBtn = document.createElement("button");
    outBtn.type = "button";
    outBtn.id = "logout-btn";
    outBtn.className = "sm";
    outBtn.textContent = t("btnLogout");
    outBtn.addEventListener("click", async () => {
      await api("/api/auth/logout", { method: "POST", body: "{}" });
      if(state.autoRefreshTimer)clearInterval(state.autoRefreshTimer);
      Object.assign(state,{user:null,dashboards:[],dashboardId:null,summary:null,orders:[],diagnostics:null,webhooksData:null,integrationsData:null,autoRefreshTimer:null});
      setAuthMode("login");
      $("#auth-form [name=password]").value="";
      $("#new-token").textContent="";
      $("#new-token").classList.add("hidden");
      $("#app-view").classList.add("hidden");
      $("#auth-view").classList.remove("hidden");
      area.replaceChildren();
    });
    area.append(userSpan, outBtn);

    const sel = $("#dashboard-select");
    const prevId = urlParams.get("dashboard_id") || state.dashboardId;
    sel.replaceChildren();
    for (const d of state.dashboards) {
      const opt = document.createElement("option");
      opt.value = d.id;
      opt.textContent = `${d.name} (${d.currency})`;
      sel.append(opt);
    }
    if (prevId && state.dashboards.some((d) => d.id === prevId)) {
      sel.value = prevId;
    }
    state.dashboardId = sel.value;

    if (!$("#from-date").value || !$("#to-date").value) {
      setDatePreset("30d");
    }

    if (urlParams.get("meta_oauth") === "connected") {
      switchView("integrations");
      history.replaceState({}, "", "/");
    }

    await refresh();
  } catch {
    state.user = null;
    $("#app-view").classList.add("hidden");
    $("#auth-view").classList.remove("hidden");
  }
}

function buildFilterQuery(extra = {}) {
  const q = new URLSearchParams();
  const from = $("#from-date").value;
  const to = $("#to-date").value;
  const platform = $("#filter-platform").value;
  const campaign = $("#filter-campaign").value.trim();
  const ad = $("#filter-ad").value.trim();
  const model = $("#campaign-model-select")?.value || "last_touch";
  if (from) q.set("from", from);
  if (to) q.set("to", to);
  if (platform && platform !== "all") q.set("platform", platform);
  if (campaign) q.set("campaign", campaign);
  if (ad) q.set("ad", ad);
  if (model) q.set("model", model);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  }
  return q.toString();
}

async function refresh() {
  if (!state.dashboardId) return;
  const base = `/api/dashboards/${state.dashboardId}`;
  const qs = buildFilterQuery();
  const orderQs = buildFilterQuery({
    status: state.orderStatusFilter,
    search: $("#orders-search")?.value?.trim() || "",
    limit: 150,
  });

  const [summary, ordersRes, usage, utmInfo, diagnostics, integrations, webhooks, tokens, events, members] =
    await Promise.all([
      api(`${base}/summary?${qs}`),
      api(`${base}/orders?${orderQs}`),
      api(`${base}/usage`),
      api("/api/meta/utm-template"),
      api(`${base}/diagnostics`),
      api(`${base}/integrations`),
      api(`${base}/webhooks`),
      api(`${base}/api-tokens`),
      api(`${base}/events?limit=50`),
      api(`${base}/members`),
    ]);

  state.summary = summary;
  state.orders = ordersRes.orders || [];
  state.diagnostics = diagnostics;
  state.integrationsData = integrations;
  state.webhooksData = webhooks;
  state.utmPresets = utmInfo.presets || {};

  state.lastUpdatedDate = new Date();
  $("#last-updated-label").textContent = `${t("updatedAt")} ${state.lastUpdatedDate.toLocaleTimeString(state.lang)}`;

  renderOverview();
  renderCampaignsFull();
  renderOrdersTable();
  renderUtmGenerator(utmInfo.template);
  renderIntegrations(integrations, webhooks, tokens.tokens || []);
  await renderDiagnostics(diagnostics, usage, events.events || [], webhooks.logs || []);
  renderSettings(members.members || []);
}

// ---------- Renderização: Visão Geral ----------
function renderOverview() {
  const s = state.summary;
  const d = state.diagnostics;
  if (!s) return;

  // Onboarding wizard
  const wiz = $("#onboarding-wizard");
  wiz.classList.toggle("hidden", state.wizardHidden);
  if (!state.wizardHidden && d) {
    const step1Done = d.tracker.total_events > 0 || d.tracker.total_touches > 0;
    const step2Done = d.webhooks.active_api_tokens > 0 || d.attribution.total_orders > 0;
    const step3Done = d.meta_ads.ad_accounts.length > 0 || d.capi.enabled;
    const step4Done = d.attribution.attributed_approved > 0;
    const steps = [
      { done: step1Done, title: t("wiz1Title"), desc: t("wiz1Desc"), view: "integrations", btn: t("wizGoIntegrations") },
      { done: step2Done, title: t("wiz2Title"), desc: t("wiz2Desc"), view: "integrations", btn: t("wizGoIntegrations") },
      { done: step3Done, title: t("wiz3Title"), desc: t("wiz3Desc"), view: "integrations", btn: t("wizGoIntegrations") },
      { done: step4Done, title: t("wiz4Title"), desc: t("wiz4Desc"), view: "utm", btn: t("wizGoUtm") },
    ];
    const container = $("#wizard-steps");
    container.innerHTML = steps.map((st) => `
      <div class="wizard-step ${st.done ? "done" : ""}">
        <div>
          <div class="step-num">
            <span class="badge ${st.done ? "approved" : "pending"}">${st.done ? "✓ " + t("wizDone") : t("wizPending")}</span>
          </div>
          <h3 style="margin:8px 0 4px;">${escapeHtml(st.title)}</h3>
          <p class="muted small" style="margin:0;">${escapeHtml(st.desc)}</p>
        </div>
        <button type="button" class="sm wiz-jump-btn" data-jump="${st.view}">${escapeHtml(st.btn)}</button>
      </div>
    `).join("");
    container.querySelectorAll(".wiz-jump-btn").forEach((b) => {
      b.addEventListener("click", () => switchView(b.dataset.jump));
    });
  }

  const isGross = state.viewMode === "gross";
  const revVal = isGross ? s.revenue.grossCents : s.revenue.netCents;
  const roasVal = isGross ? s.result.roasGross : s.result.roasNet;

  const isEn = state.lang === "en";
  const kpis = [
    {
      label: t("kpiApproved"),
      value: String(s.orders.approved),
      sub: isEn
        ? `Pend: ${s.orders.pending} · Canc: ${(s.orders.cancelled || 0) + (s.orders.refused || 0)} · Ref: ${(s.orders.refunded || 0) + (s.orders.chargeback || 0)}`
        : `Pend: ${s.orders.pending} · Canc: ${(s.orders.cancelled || 0) + (s.orders.refused || 0)} · Reemb: ${(s.orders.refunded || 0) + (s.orders.chargeback || 0)}`,
    },
    {
      label: isGross ? t("kpiRevenueGross") : t("kpiRevenueNet"),
      value: money(revVal),
      sub: isEn
        ? `Pend: ${money(s.revenue.pendingNetCents)} · Ref: ${money(s.revenue.refundedCents)}`
        : `Pend: ${money(s.revenue.pendingNetCents)} · Reemb: ${money(s.revenue.refundedCents)}`,
    },
    {
      label: t("kpiSpend"),
      value: money(s.ads.spendCents),
      sub: `CPM: ${money(s.ads.cpmCents)} · Impr: ${num(s.ads.impressions)}`,
    },
    {
      label: t("kpiProfit"),
      value: money(s.result.profitCents),
      cls: s.result.profitCents > 0 ? "pos" : (s.result.profitCents < 0 ? "neg" : ""),
      sub: `${isEn ? "Margin" : "Margem"}: ${pct(s.result.profitMargin)}`,
    },
    {
      label: t("kpiRoas"),
      value: num(roasVal, "x"),
      cls: roasVal != null && roasVal >= 1.5 ? "pos" : "",
      sub: isGross
        ? `${isEn ? "Net" : "Líq"}: ${num(s.result.roasNet, "x")}`
        : `${isEn ? "Gross" : "Bruto"}: ${num(s.result.roasGross, "x")}`,
    },
    {
      label: t("kpiRoi"),
      value: pct(s.result.roi),
      cls: s.result.roi != null && s.result.roi > 0 ? "pos" : (s.result.roi < 0 ? "neg" : ""),
      sub: `${isEn ? "Total ROI" : "ROI Total"}: ${pct(s.result.roiTotal)}`,
    },
    {
      label: t("kpiCpa"),
      value: money(s.result.cpaCents),
      sub: `${t("kpiAvgTicket")}: ${money(s.result.avgTicketCents)}`,
    },
    {
      label: `${t("kpiCtr")} & ${t("kpiCpc")}`,
      value: pct(s.ads.ctr),
      sub: `${t("kpiCpc")}: ${money(s.ads.cpcCents)} · ${isEn ? "Clicks" : "Cliques"}: ${num(s.ads.clicks)}`,
    },
    {
      label: t("kpiApprovalRate"),
      value: pct(s.result.approvalRate),
      sub: `${isEn ? "Total orders" : "Total pedidos"}: ${s.orders.total}`,
    },
    {
      label: t("kpiAttributionRate"),
      value: pct(s.result.attributionRate),
      sub: `${isEn ? "Tracked" : "Rastreadas"}: ${s.orders.attributedApproved ?? s.orders.approved} / ${s.orders.approved}`,
    },
  ];

  $("#kpis").innerHTML = kpis.map((k) => `
    <div class="kpi">
      <div class="label">${escapeHtml(k.label)}</div>
      <div class="value ${k.cls || ""}">${escapeHtml(k.value)}</div>
      <div class="sub">${escapeHtml(k.sub || "")}</div>
    </div>
  `).join("");

  renderDailyChart(s.daily || []);
  renderFunnel(s);

  // Tabela resumo no Overview
  const tbody = $("#breakdown-table tbody");
  const rows = s.breakdown || [];
  tbody.innerHTML = rows.slice(0, 25).map((r) => {
    const rev = isGross ? r.gross_cents : r.net_cents;
    const roas = isGross ? r.roas_gross : r.roas_net;
    return `<tr>
      <td><strong>${escapeHtml(r.campaign_name || r.campaign_external_id || "(sem campanha)")}</strong></td>
      <td>${escapeHtml(r.adset_name || "—")}</td>
      <td>${escapeHtml(r.ad_name || "—")}</td>
      <td>${money(r.spend_cents)}</td>
      <td>${num(r.clicks)} <span class="muted">(${pct(r.ctr)})</span></td>
      <td>${money(r.cpc_cents)}</td>
      <td>${num(r.approved_count)}</td>
      <td>${money(rev)}</td>
      <td>${num(roas, "x")}</td>
      <td>${money(r.cpa_cents)}</td>
      <td>${pct(r.roi)}</td>
      <td class="${r.profit_cents > 0 ? "pos" : (r.profit_cents < 0 ? "neg" : "")}"><strong>${money(r.profit_cents)}</strong></td>
    </tr>`;
  }).join("");
  $("#breakdown-empty").classList.toggle("hidden", rows.length > 0);
}

function renderDailyChart(daily) {
  const box = $("#daily-chart");
  if (!daily.length) {
    box.innerHTML = `<p class="muted small" style="padding:40px 0;text-align:center;">${escapeHtml(t("emptyBreakdown"))}</p>`;
    return;
  }
  const w = 660;
  const h = 190;
  const padL = 12;
  const padR = 12;
  const padT = 14;
  const padB = 26;
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;
  const isGross = state.viewMode === "gross";

  const maxVal = Math.max(
    100,
    ...daily.map((d) => Math.max(isGross ? d.gross_cents : d.net_cents, d.spend_cents, Math.abs(d.profit_cents))),
  );
  const stepW = innerW / daily.length;
  const barW = Math.max(4, Math.min(18, stepW * 0.28));

  const bars = daily.map((d, idx) => {
    const cx = padL + idx * stepW + stepW / 2;
    const rev = isGross ? d.gross_cents : d.net_cents;
    const revH = Math.round((rev / maxVal) * innerH);
    const spH = Math.round((d.spend_cents / maxVal) * innerH);
    const prH = Math.round((Math.max(0, d.profit_cents) / maxVal) * innerH);
    const baseY = padT + innerH;
    const showLabel = daily.length <= 12 || idx % Math.ceil(daily.length / 8) === 0;
    return `
      <g>
        <title>${escapeHtml(d.date)} | Rev: ${money(rev)} | Spend: ${money(d.spend_cents)} | Profit: ${money(d.profit_cents)}</title>
        <rect x="${(cx - barW * 1.5).toFixed(1)}" y="${baseY - revH}" width="${barW.toFixed(1)}" height="${revH}" rx="2" fill="#3b82f6" />
        <rect x="${(cx - barW * 0.4).toFixed(1)}" y="${baseY - spH}" width="${barW.toFixed(1)}" height="${spH}" rx="2" fill="#f59e0b" />
        <rect x="${(cx + barW * 0.7).toFixed(1)}" y="${baseY - prH}" width="${barW.toFixed(1)}" height="${prH}" rx="2" fill="#10b981" />
        ${showLabel ? `<text x="${cx.toFixed(1)}" y="${h - 6}" fill="#8a99b8" font-size="10" text-anchor="middle">${escapeHtml(d.date.slice(5))}</text>` : ""}
      </g>
    `;
  }).join("");

  box.innerHTML = `<svg viewBox="0 0 ${w} ${h}" width="100%" height="195" role="img" aria-label="Daily financial chart">
    <line x1="${padL}" y1="${padT + innerH}" x2="${w - padR}" y2="${padT + innerH}" stroke="#22304a" stroke-width="1" />
    ${bars}
  </svg>`;
}

function renderFunnel(s) {
  const steps = [
    [t("funnelImpressions"), s.ads.impressions],
    [t("funnelClicks"), s.ads.clicks],
    [t("funnelPageViews"), s.ads.pageViews],
    [t("funnelIC"), s.ads.initiateCheckouts],
    [t("funnelSales"), s.orders.approved],
  ];
  const peak = Math.max(1, ...steps.map(([, v]) => Number(v || 0)));
  $("#funnel-box").innerHTML = steps.map(([label, val]) => {
    const widthPct = Math.max(3, Math.round((Number(val || 0) / peak) * 100));
    return `
      <div class="funnel-step">
        <div class="funnel-head"><span>${escapeHtml(label)}</span><span class="tabular">${num(val)}</span></div>
        <div class="funnel-bar-bg"><div class="funnel-bar-fill" style="width:${widthPct}%"></div></div>
      </div>
    `;
  }).join("");
}

$("#hide-wizard-btn").addEventListener("click", () => {
  state.wizardHidden = true;
  try { localStorage.setItem("tracker_hide_wizard", "1"); } catch {}
  $("#onboarding-wizard").classList.add("hidden");
});

// ---------- Renderização: Aba Campanhas Completa ----------
function renderCampaignsFull() {
  const s = state.summary;
  if (!s) return;
  const level = $("#campaign-level-select").value;
  const sortBy = $("#campaign-sort-select").value;
  const isGross = state.viewMode === "gross";

  const grouped = new Map();
  for (const r of (s.breakdown || [])) {
    const campKey = r.campaign_external_id || r.campaign_name || "(sem campanha)";
    const adsetKey = r.adset_external_id || r.adset_name || "";
    const adKey = r.ad_external_id || r.ad_name || "";
    const key = level === "campaign"
      ? campKey
      : (level === "adset" ? `${campKey}::${adsetKey}` : `${campKey}::${adsetKey}::${adKey}`);
    const cur = grouped.get(key) || {
      platform: r.platform || "—",
      campaign_name: r.campaign_name || r.campaign_external_id || "(sem campanha)",
      adset_name: level === "campaign" ? "—" : (r.adset_name || r.adset_external_id || "—"),
      ad_name: level === "ad" ? (r.ad_name || r.ad_external_id || "—") : "—",
      spend_cents: 0, impressions: 0, clicks: 0,
      approved_count: 0, pending_count: 0, refunded_count: 0,
      gross_cents: 0, net_cents: 0, profit_cents: 0,
    };
    if (r.spend_cents > 0 && r.platform) cur.platform = r.platform;
    cur.spend_cents += Number(r.spend_cents || 0);
    cur.impressions += Number(r.impressions || 0);
    cur.clicks += Number(r.clicks || 0);
    cur.approved_count += Number(r.approved_count || 0);
    cur.pending_count += Number(r.pending_count || 0);
    cur.refunded_count += Number(r.refunded_count || 0);
    cur.gross_cents += Number(r.gross_cents || 0);
    cur.net_cents += Number(r.net_cents || 0);
    cur.profit_cents += Number(r.profit_cents || 0);
    grouped.set(key, cur);
  }

  const list = [...grouped.values()].map((r) => {
    const rev = isGross ? r.gross_cents : r.net_cents;
    return {
      ...r,
      rev,
      ctr: r.impressions ? r.clicks / r.impressions : null,
      cpc: r.clicks ? Math.round(r.spend_cents / r.clicks) : null,
      roas: r.spend_cents ? rev / r.spend_cents : null,
      cpa: r.approved_count ? Math.round(r.spend_cents / r.approved_count) : null,
      roi: r.spend_cents ? r.profit_cents / r.spend_cents : null,
    };
  });

  list.sort((a, b) => {
    if (sortBy === "roas") return (b.roas ?? -1) - (a.roas ?? -1);
    if (sortBy === "spend") return b.spend_cents - a.spend_cents;
    if (sortBy === "sales") return b.approved_count - a.approved_count;
    return b.profit_cents - a.profit_cents;
  });

  $("#campaigns-full-table tbody").innerHTML = list.map((r) => `<tr>
    <td><span class="badge">${escapeHtml(r.platform)}</span></td>
    <td><strong>${escapeHtml(r.campaign_name)}</strong></td>
    <td>${escapeHtml(r.adset_name)}</td>
    <td>${escapeHtml(r.ad_name)}</td>
    <td>${money(r.spend_cents)}</td>
    <td>${num(r.clicks)} <span class="muted">(${pct(r.ctr)})</span></td>
    <td>${money(r.cpc)}</td>
    <td>${num(r.approved_count)} <span class="muted small">(P:${num(r.pending_count)})</span></td>
    <td>${money(r.rev)}</td>
    <td>${num(r.roas, "x")}</td>
    <td>${money(r.cpa)}</td>
    <td>${pct(r.roi)}</td>
    <td class="${r.profit_cents > 0 ? "pos" : (r.profit_cents < 0 ? "neg" : "")}"><strong>${money(r.profit_cents)}</strong></td>
  </tr>`).join("");
}

$("#campaign-model-select").addEventListener("change", () => refresh());
$("#campaign-level-select").addEventListener("change", () => renderCampaignsFull());
$("#campaign-sort-select").addEventListener("change", () => renderCampaignsFull());
$("#btn-toggle-spend-form").addEventListener("click", () => {
  const form = $("#manual-spend-form");
  form.classList.toggle("hidden");
  if (!form.elements.date.value) form.elements.date.value = new Date().toISOString().slice(0, 10);
});

$("#manual-spend-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  try {
    await api(`/api/dashboards/${state.dashboardId}/spend`, {
      method: "POST",
      body: JSON.stringify(Object.fromEntries(fd.entries())),
    });
    await refresh();
    $("#manual-spend-msg").textContent = "Investimento registrado.";
  } catch (e) {
    $("#manual-spend-msg").textContent = e.message;
  }
});

// ---------- Renderização: Aba Vendas & Inspetor de Atribuição ----------
function renderOrdersTable() {
  const tbody = $("#orders-table tbody");
  tbody.innerHTML = state.orders.map((o) => `<tr>
    <td><strong>${escapeHtml(o.external_order_id)}</strong><br><span class="muted small">${escapeHtml(o.customer_email_masked || "—")}</span></td>
    <td>${escapeHtml(o.platform)}</td>
    <td><span class="badge ${escapeHtml(o.status)}">${escapeHtml(o.status)}</span></td>
    <td>${money(o.gross_cents)}</td>
    <td>${money(o.net_cents)}</td>
    <td>${escapeHtml(o.campaign_name || "—")}<br><span class="muted small">${escapeHtml(o.ad_name || "")}</span></td>
    <td><span class="badge">${escapeHtml(o.attribution_source)}</span>${o.unattributed_reason ? `<br><span class="muted small">${escapeHtml(o.unattributed_reason)}</span>` : ""}</td>
    <td><span class="badge ${escapeHtml(o.capi_status)}">${escapeHtml(o.capi_status || "—")}</span></td>
    <td class="small">${escapeHtml(fmtDate(o.created_at))}</td>
    <td><button type="button" class="sm inspect-order-btn" data-order-id="${escapeHtml(o.id)}">${escapeHtml(t("btnInspect"))}</button></td>
  </tr>`).join("");
  $("#orders-empty").classList.toggle("hidden", state.orders.length > 0);
  tbody.querySelectorAll(".inspect-order-btn").forEach((b) => {
    b.addEventListener("click", () => openOrderInspector(b.dataset.orderId));
  });
}

$$("#orders-status-pills .pill").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.orderStatusFilter = btn.dataset.status;
    $$("#orders-status-pills .pill").forEach((p) => p.classList.toggle("active", p === btn));
    refresh();
  });
});

$("#orders-search").addEventListener("change", () => refresh());

async function openOrderInspector(orderId) {
  const detail = await api(`/api/dashboards/${state.dashboardId}/orders/${orderId}`);
  const o = detail.order;
  $("#order-modal-title").textContent = `Pedido ${o.external_order_id} (${o.platform})`;
  $("#order-modal-body").innerHTML = `
    <div class="kv-grid">
      <div class="kv-item"><div class="k">Status</div><div class="v"><span class="badge ${escapeHtml(o.status)}">${escapeHtml(o.status)}</span></div></div>
      <div class="kv-item"><div class="k">Bruto / Líquido</div><div class="v">${money(o.gross_cents)} / ${money(o.net_cents)}</div></div>
      <div class="kv-item"><div class="k">Comprador (LGPD)</div><div class="v">${escapeHtml(o.customer_email_masked || "Anônimo")}</div></div>
      <div class="kv-item"><div class="k">Fonte de Atribuição</div><div class="v">${escapeHtml(o.attribution_source)} ${o.unattributed_reason ? `(${escapeHtml(o.unattributed_reason)})` : ""}</div></div>
      <div class="kv-item"><div class="k">Campanha / Conjunto / Anúncio</div><div class="v">${escapeHtml(o.campaign_name || "—")} / ${escapeHtml(o.adset_name || "—")} / ${escapeHtml(o.ad_name || "—")}</div></div>
      <div class="kv-item"><div class="k">Status Meta CAPI</div><div class="v"><span class="badge ${escapeHtml(o.capi_status)}">${escapeHtml(o.capi_status)}</span></div></div>
    </div>
    <h3>Histórico de Status</h3>
    <pre class="snippet">${escapeHtml(JSON.stringify(detail.history, null, 2))}</pre>
    <h3>Toques na Jornada do Visitante (${detail.touches.length})</h3>
    <pre class="snippet">${escapeHtml(JSON.stringify(detail.touches, null, 2))}</pre>
    <h3>Parâmetros de Rastreamento Brutos</h3>
    <pre class="snippet">${escapeHtml(JSON.stringify(o.tracking, null, 2))}</pre>
  `;
  $("#order-detail-modal").classList.remove("hidden");
}

$("#close-order-modal").addEventListener("click", () => $("#order-detail-modal").classList.add("hidden"));

// Exportações CSV
$("#btn-export-campaigns").addEventListener("click", () => {
  location.href = `/api/dashboards/${state.dashboardId}/export/campaigns.csv?${buildFilterQuery()}`;
});
$("#overview-export-campaigns").addEventListener("click", () => {
  location.href = `/api/dashboards/${state.dashboardId}/export/campaigns.csv?${buildFilterQuery()}`;
});
$("#btn-export-orders").addEventListener("click", () => {
  location.href = `/api/dashboards/${state.dashboardId}/export/orders.csv?${buildFilterQuery({ status: state.orderStatusFilter })}`;
});

// ---------- Renderização: Gerador de UTMs ----------
const NETWORK_FIELD_DEFAULTS = {
  meta: { source: "facebook", campaign: "{{campaign.name}}|{{campaign.id}}", medium: "{{adset.name}}|{{adset.id}}", content: "{{ad.name}}|{{ad.id}}", term: "{{placement}}" },
  google: { source: "google", campaign: "{_campaignname}|{campaignid}", medium: "{_adgroupname}|{adgroupid}", content: "{creative}", term: "{keyword}" },
  tiktok: { source: "tiktok", campaign: "__CAMPAIGN_NAME__|__CAMPAIGN_ID__", medium: "__AID_NAME__|__AID__", content: "__CID_NAME__|__CID__", term: "__PLACEMENT__" },
  kwai: { source: "kwai", campaign: "{{campaign_name}}|{{campaign_id}}", medium: "{{unit_name}}|{{unit_id}}", content: "{{creative_name}}|{{creative_id}}", term: "" },
  taboola: { source: "taboola", campaign: "{campaign_name}|{campaign_id}", medium: "{site}|{site_id}", content: "{campaign_item_id}", term: "" },
  custom: { source: "whatsapp", campaign: "oferta-vip|001", medium: "grupo-01|01", content: "link-bio|01", term: "organico" },
};

function renderUtmGenerator(defaultTemplate) {
  const dash = state.dashboards.find((d) => d.id === state.dashboardId);
  const pubKey = dash ? dash.public_key : "";
  const preset = $("#utm-checkout-preset").value;
  const domains = $("#utm-checkout-domains").value.trim();

  const pairs = [
    ["utm_source", $("#utm-f-source").value.trim()],
    ["utm_campaign", $("#utm-f-campaign").value.trim()],
    ["utm_medium", $("#utm-f-medium").value.trim()],
    ["utm_content", $("#utm-f-content").value.trim()],
    ["utm_term", $("#utm-f-term").value.trim()],
  ].filter(([, v]) => v.length > 0);

  const queryStr = pairs.map(([k, v]) => `${k}=${v.replace(/\s+/g, "%20")}`).join("&") || defaultTemplate || "";
  $("#utm-template").textContent = queryStr;

  const baseUrl = $("#utm-base-url").value.trim() || "https://sua-loja.exemplo.com";
  const sep = baseUrl.includes("?") ? "&" : "?";
  $("#utm-built-url").textContent = queryStr ? `${baseUrl}${sep}${queryStr}` : baseUrl;

  const attrs = [`src="${location.origin}/tracker.js"`, `data-public-key="${pubKey}"`];
  if (domains) attrs.push(`data-checkout-origins="${domains}"`);
  if (preset === "hotmart") attrs.push("data-prevent-subids");
  if (preset === "lgpd") attrs.push("data-consent-required");
  attrs.push("async", "defer");
  const snippet = `<script ${attrs.join(" ")}><\/script>`;
  $("#utm-script-preview").textContent = snippet;
  $("#script-snippet").textContent = `<script src="${location.origin}/tracker.js" data-public-key="${pubKey}" async defer><\/script>`;
}

$("#utm-network-select").addEventListener("change", (ev) => {
  const d = NETWORK_FIELD_DEFAULTS[ev.target.value] || NETWORK_FIELD_DEFAULTS.meta;
  $("#utm-f-source").value = d.source;
  $("#utm-f-campaign").value = d.campaign;
  $("#utm-f-medium").value = d.medium;
  $("#utm-f-content").value = d.content;
  $("#utm-f-term").value = d.term;
  renderUtmGenerator();
});

["#utm-checkout-preset", "#utm-base-url", "#utm-f-source", "#utm-f-campaign", "#utm-f-medium", "#utm-f-content", "#utm-f-term", "#utm-checkout-domains"].forEach((sel) => {
  $(sel).addEventListener("input", () => renderUtmGenerator());
});

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    $("#utm-copy-feedback").textContent = t("copiedMsg");
    setTimeout(() => { $("#utm-copy-feedback").textContent = ""; }, 2500);
  } catch {}
}
$("#btn-copy-utm-query").addEventListener("click", () => copyText($("#utm-template").textContent));
$("#btn-copy-utm-url").addEventListener("click", () => copyText($("#utm-built-url").textContent));
$("#btn-copy-utm-script").addEventListener("click", () => copyText($("#utm-script-preview").textContent));

// ---------- Renderização: Integrações, OAuth Meta & Webhooks ----------
function updateWebhookPreview() {
  if (!state.dashboardId) return;
  const gw = $("#webhook-gateway-select").value;
  const gwList = state.webhooksData?.gateways || [];
  const spec = gwList.find((g) => g.id === gw);
  $("#webhook-gateway-desc").textContent = spec
    ? `${state.lang === "en" ? spec.descriptionEn : spec.descriptionPt} · Header: ${spec.signatureHeader}`
    : "";
  const url = gw === "generic"
    ? `${location.origin}/api/ingest/orders`
    : `${location.origin}/api/webhooks/${gw}?dashboard_id=${state.dashboardId}`;
  $("#webhook-url-preview").textContent = url;
}

$("#webhook-gateway-select").addEventListener("change", updateWebhookPreview);

function renderIntegrations(data, webhooks, tokens) {
  const dash = state.dashboards.find((d) => d.id === state.dashboardId);
  const admin = ["owner", "admin"].includes(dash?.member_role);

  const form = $("#integrations-form");
  form.elements.origins.value = (data.settings.origins || []).join("\n");
  form.elements.pixel_id.value = data.settings.pixel_id || "";
  form.elements.test_event_code.value = data.settings.test_event_code || "";
  form.elements.capi_enabled.checked = Boolean(data.settings.capi_enabled);
  form.querySelectorAll("input,textarea,button").forEach((el) => { el.disabled = !admin; });

  // Meta OAuth Status
  const oauth = data.meta_oauth || {};
  const banner = $("#meta-oauth-banner");
  if (oauth.connected) {
    banner.className = "alert ok";
    banner.textContent = `Conectado (${oauth.auth_mode}): ${oauth.meta_user_name || "Meta"} · ${(oauth.discovered_accounts || []).length} conta(s) descoberta(s).`;
    $("#btn-meta-disconnect").classList.toggle("hidden", !admin);
  } else if (oauth.server_configured) {
    banner.className = "alert";
    banner.textContent = "OAuth Meta configurado no servidor. Clique em Conectar para autorizar e listar suas contas.";
    $("#btn-meta-disconnect").classList.add("hidden");
  } else {
    banner.className = "alert warn";
    banner.textContent = "OAuth público aguarda META_APP_ID e META_APP_SECRET no ambiente. Você já pode descobrir e selecionar contas imediatamente colando um Token de Usuário do Sistema abaixo.";
    $("#btn-meta-disconnect").classList.add("hidden");
  }

  const discBox = $("#meta-discovered-box");
  const discList = $("#meta-discovered-list");
  const discAccounts = oauth.discovered_accounts || [];
  discBox.classList.toggle("hidden", discAccounts.length === 0);
  discList.innerHTML = discAccounts.map((a) => `
    <label class="inline-row" style="margin:6px 0;">
      <input type="checkbox" class="meta-disc-chk" value="${escapeHtml(a.externalId)}" checked>
      <span><strong>${escapeHtml(a.name)}</strong> (${escapeHtml(a.externalId)} · ${escapeHtml(a.currency)})</span>
    </label>
  `).join("");

  // Contas Meta vinculadas
  const accDiv = $("#meta-accounts");
  accDiv.replaceChildren();
  if (!(data.ad_accounts || []).length) {
    accDiv.innerHTML = `<p class="muted small">Nenhuma conta de anúncio vinculada ainda.</p>`;
  }
  for (const account of (data.ad_accounts || [])) {
    const row = document.createElement("div");
    row.className = "inline-row";
    row.style.margin = "8px 0";
    const info = document.createElement("span");
    info.textContent = `${account.name || account.external_id} (${account.external_id}) — ${account.has_token ? "token cifrado" : "sem token"} `;
    row.append(info);
    if (account.platform === "meta" && admin) {
      const syncBtn = document.createElement("button");
      syncBtn.type = "button";
      syncBtn.className = "sm";
      syncBtn.textContent = t("btnSyncNow");
      syncBtn.addEventListener("click", async () => {
        syncBtn.disabled = true;
        try {
          await api(`/api/dashboards/${state.dashboardId}/ad-accounts/${account.id}/meta-sync`, { method: "POST", body: "{}" });
          $("#integration-message").textContent = "Sincronização de 28 dias enfileirada.";
          await refresh();
        } catch (e) {
          $("#integration-message").textContent = e.message;
        } finally {
          syncBtn.disabled = false;
        }
      });
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "sm danger";
      delBtn.textContent = t("btnRemove");
      delBtn.addEventListener("click", async () => {
        await api(`/api/dashboards/${state.dashboardId}/ad-accounts/${account.id}`, { method: "DELETE" });
        await refresh();
      });
      row.append(syncBtn, delBtn);
    }
    accDiv.append(row);
  }

  // Webhooks configurados
  updateWebhookPreview();
  const epDiv = $("#webhook-endpoints-list");
  const eps = webhooks.endpoints || [];
  epDiv.innerHTML = eps.length
    ? eps.map((ep) => `<div class="small" style="margin:6px 0;">
        <span class="badge connected">${escapeHtml(ep.gateway)}</span>
        ${ep.has_secret ? "Assinatura criptográfica ativa" : "Autenticação via token"}
        · Recebidos: ${ep.received_count} · Erros: ${ep.error_count}
      </div>`).join("")
    : `<p class="muted small">Nenhum segredo específico salvo. Os gateways podem autenticar usando um Token de API abaixo.</p>`;

  // Tokens de API
  const tkBody = $("#tokens-table tbody");
  tkBody.innerHTML = tokens.map((tk) => `<tr>
    <td>${escapeHtml(tk.name)}</td>
    <td class="small">${escapeHtml(fmtDate(tk.last_used_at))}</td>
    <td><span class="badge ${tk.revoked_at ? "dead" : "approved"}">${tk.revoked_at ? "revogado" : "ativo"}</span></td>
    <td>${(!tk.revoked_at && admin) ? `<button type="button" class="sm danger revoke-tk-btn" data-id="${escapeHtml(tk.id)}">${escapeHtml(t("btnRevoke"))}</button>` : "—"}</td>
  </tr>`).join("");
  tkBody.querySelectorAll(".revoke-tk-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      await api(`/api/dashboards/${state.dashboardId}/api-tokens/${b.dataset.id}/revoke`, { method: "POST", body: "{}" });
      await refresh();
    });
  });

  $("#create-token").disabled = !admin;
  $("#new-dashboard").disabled = !admin;
}

$("#integrations-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target.elements;
  try {
    await api(`/api/dashboards/${state.dashboardId}/integrations`, {
      method: "POST",
      body: JSON.stringify({
        origins: f.origins.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        pixel_id: f.pixel_id.value.trim(),
        capi_token: f.capi_token.value,
        test_event_code: f.test_event_code.value.trim(),
        capi_enabled: f.capi_enabled.checked,
      }),
    });
    f.capi_token.value = "";
    $("#integration-message").textContent = "Configuração salva.";
    await refresh();
  } catch (e) {
    $("#integration-message").textContent = e.message;
  }
});

$("#btn-meta-oauth").addEventListener("click", async () => {
  try {
    const res = await api(`/api/dashboards/${state.dashboardId}/meta/oauth/start`, { method: "POST", body: "{}" });
    if (res.authorize_url) location.href = res.authorize_url;
  } catch (e) {
    $("#integration-message").textContent = e.message;
  }
});

$("#btn-meta-disconnect").addEventListener("click", async () => {
  await api(`/api/dashboards/${state.dashboardId}/meta/connection`, { method: "DELETE" });
  await refresh();
});

$("#meta-discover-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target.elements;
  try {
    const res = await api(`/api/dashboards/${state.dashboardId}/meta/discover-token`, {
      method: "POST",
      body: JSON.stringify({ access_token: f.access_token.value }),
    });
    f.access_token.value = "";
    $("#integration-message").textContent = `${res.discovered_accounts.length} conta(s) encontrada(s). Selecione abaixo para vincular.`;
    await refresh();
  } catch (e) {
    $("#integration-message").textContent = e.message;
  }
});

$("#btn-link-discovered").addEventListener("click", async () => {
  const ids = $$(".meta-disc-chk:checked").map((c) => c.value);
  if (!ids.length) return;
  try {
    await api(`/api/dashboards/${state.dashboardId}/meta/select-accounts`, {
      method: "POST",
      body: JSON.stringify({ account_ids: ids }),
    });
    $("#integration-message").textContent = "Contas vinculadas com sucesso!";
    await refresh();
  } catch (e) {
    $("#integration-message").textContent = e.message;
  }
});

$("#meta-account-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target.elements;
  try {
    await api(`/api/dashboards/${state.dashboardId}/ad-accounts`, {
      method: "POST",
      body: JSON.stringify({
        platform: "meta",
        external_id: f.external_id.value.trim(),
        name: f.name.value.trim(),
        access_token: f.access_token.value,
      }),
    });
    f.access_token.value = "";
    $("#integration-message").textContent = "Conta salva. A verificação externa depende de sincronização autorizada.";
    await refresh();
  } catch (e) {
    $("#integration-message").textContent = e.message;
  }
});

$("#webhook-secret-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const gw = $("#webhook-gateway-select").value;
  const secret = ev.target.elements.secret.value;
  try {
    await api(`/api/dashboards/${state.dashboardId}/webhooks`, {
      method: "POST",
      body: JSON.stringify({ gateway: gw, secret }),
    });
    ev.target.elements.secret.value = "";
    $("#webhook-msg").textContent = "Configuração do webhook salva e cifrada.";
    await refresh();
  } catch (e) {
    $("#webhook-msg").textContent = e.message;
  }
});

$("#btn-test-webhook").addEventListener("click", async () => {
  try {
    const tkRes = await api(`/api/dashboards/${state.dashboardId}/api-tokens`, {
      method: "POST",
      body: JSON.stringify({ name: "Teste temporário de diagnóstico" }),
    });
    const gw = $("#webhook-gateway-select").value;
    const sample = gw === "hotmart"
      ? { isTest: true, event: "PURCHASE_APPROVED", data: { purchase: { transaction: "HP_DIAG_1", price: { value: 97, currency_value: "BRL" } }, buyer: { email: "teste@exemplo.com" }, product: { name: "Produto Teste" } } }
      : (gw === "kiwify"
          ? { isTest: true, order_id: "KW_DIAG_1", order_status: "paid", Commissions: { charge_amount: 9700, my_commission: 8900 } }
          : { isTest: true, order_id: "DIAG-1", status: "approved", amount_cents: 9700 });
    const check = await fetch(`/api/webhooks/${gw}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-token": tkRes.token },
      body: JSON.stringify(sample),
    }).then((r) => r.json());
    const list = await api(`/api/dashboards/${state.dashboardId}/api-tokens`);
    const created = (list.tokens || []).find((x) => x.name === "Teste temporário de diagnóstico" && !x.revoked_at);
    if (created) {
      await api(`/api/dashboards/${state.dashboardId}/api-tokens/${created.id}/revoke`, { method: "POST", body: "{}" });
    }
    $("#webhook-msg").textContent = check.ok
      ? `Validação ${gw} OK (status mapeado: ${check.status}; nenhum dado fictício salvo).`
      : (check.error || "Falha no teste");
    await refresh();
  } catch (e) {
    $("#webhook-msg").textContent = e.message;
  }
});

$("#create-token").addEventListener("click", async () => {
  const name = $("#new-token-name").value.trim() || "Webhook de vendas";
  const data = await api(`/api/dashboards/${state.dashboardId}/api-tokens`, {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  const el = $("#new-token");
  el.classList.remove("hidden");
  el.textContent = data.token + "\n" + data.note;
  $("#new-token-name").value = "";
  await refresh();
});

// ---------- Renderização: Diagnóstico, Filas CAPI & Uso Cloudflare ----------
async function renderDiagnostics(diag, usage, events, whLogs) {
  const dash = state.dashboards.find((d) => d.id === state.dashboardId);
  const admin = ["owner", "admin"].includes(dash?.member_role);
  const deliveriesData = await api(`/api/dashboards/${state.dashboardId}/deliveries`);

  $("#diag-cards").innerHTML = `
    <div class="kv-item">
      <div class="k">Script Coletor &amp; CORS</div>
      <div class="v"><span class="badge ${escapeHtml(diag.tracker.status)}">${escapeHtml(diag.tracker.status)}</span></div>
      <p class="muted small" style="margin:6px 0 0;">Origens: ${diag.tracker.origins_configured} · Toques: ${diag.tracker.total_touches} · Eventos: ${diag.tracker.total_events}</p>
    </div>
    <div class="kv-item">
      <div class="k">Qualidade de Atribuição</div>
      <div class="v">${pct(diag.attribution.attribution_rate)}</div>
      <p class="muted small" style="margin:6px 0 0;">Rastreadas: ${diag.attribution.attributed_approved} de ${diag.attribution.approved_orders} aprovadas</p>
    </div>
    <div class="kv-item">
      <div class="k">Meta CAPI &amp; Ads Sync</div>
      <div class="v"><span class="badge ${diag.capi.enabled ? "approved" : "pending"}">${diag.capi.enabled ? "CAPI Ativa" : "CAPI Desativada"}</span></div>
      <p class="muted small" style="margin:6px 0 0;">Contas Meta: ${diag.meta_ads.ad_accounts.length} · Tokens Webhook ativos: ${diag.webhooks.active_api_tokens}</p>
    </div>
  `;

  // Fila de jobs
  const delDiv = $("#deliveries");
  delDiv.replaceChildren();
  const list = deliveriesData.deliveries || [];
  if (!list.length) {
    delDiv.textContent = "Nenhuma entrega registrada.";
  } else {
    for (const d of list) {
      const row = document.createElement("div");
      row.className = "inline-row small";
      row.style.margin = "8px 0";
      const label = document.createElement("span");
      label.innerHTML = `<span class="badge ${escapeHtml(d.status)}">${escapeHtml(d.status)}</span> <strong>${escapeHtml(d.kind)}</strong> · ${d.attempts} tent. ${d.last_error ? `· <code>${escapeHtml(d.last_error)}</code>` : ""}`;
      row.append(label);
      if (d.status === "dead" && admin) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "sm";
        b.textContent = t("btnRetryOne");
        b.addEventListener("click", async () => {
          await api(`/api/dashboards/${state.dashboardId}/deliveries/${d.id}/retry`, { method: "POST", body: "{}" });
          await refresh();
        });
        row.append(b);
      }
      delDiv.append(row);
    }
  }

  // Webhook logs
  $("#webhook-logs-table tbody").innerHTML = whLogs.map((l) => `<tr>
    <td class="small">${escapeHtml(fmtDate(l.created_at))}</td>
    <td>${escapeHtml(l.gateway)}</td>
    <td><span class="badge ${l.status_code < 400 ? "approved" : "dead"}">${l.status_code}</span></td>
    <td>${escapeHtml(l.action)} ${l.error_code ? `(${escapeHtml(l.error_code)})` : ""}</td>
    <td>${escapeHtml(l.external_order_id || "—")}</td>
  </tr>`).join("");

  // Eventos recentes
  $("#events-table tbody").innerHTML = events.slice(0, 25).map((e) => `<tr>
    <td><strong>${escapeHtml(e.event_name)}</strong></td>
    <td class="mono">${escapeHtml(String(e.event_id).slice(0, 18))}</td>
    <td>${escapeHtml(e.utm_campaign || "—")}</td>
    <td>${e.value_cents != null ? money(e.value_cents) : "—"}</td>
    <td class="small">${escapeHtml(fmtDate(e.occurred_at))}</td>
  </tr>`).join("");

  // Barras de consumo vs limites Cloudflare Free
  const collectToday = Number(usage.usage?.collect_events || 0);
  const ordersToday = Number(usage.usage?.orders_ingested || 0);
  const reqLimit = Number(usage.free_limits_reference?.worker_requests_day || 100000);
  const queueLimit = Number(usage.free_limits_reference?.queue_operations_day || 10000);
  $("#usage-bars").innerHTML = `
    <div class="funnel-step">
      <div class="funnel-head"><span>Requests Coleta + Ingestão / Workers Free</span><span>${num(collectToday + ordersToday)} / ${num(reqLimit)}</span></div>
      <div class="funnel-bar-bg"><div class="funnel-bar-fill" style="width:${Math.min(100, Math.max(1, ((collectToday + ordersToday) / reqLimit) * 100))}%"></div></div>
    </div>
    <div class="funnel-step">
      <div class="funnel-head"><span>Operações estimadas de Fila / Queues Free</span><span>${num(ordersToday * 3)} / ${num(queueLimit)}</span></div>
      <div class="funnel-bar-bg"><div class="funnel-bar-fill" style="width:${Math.min(100, Math.max(1, ((ordersToday * 3) / queueLimit) * 100))}%"></div></div>
    </div>
  `;
  $("#usage").textContent = JSON.stringify(usage, null, 2);
}

$("#btn-retry-all-dead").addEventListener("click", async () => {
  await api(`/api/dashboards/${state.dashboardId}/deliveries/retry-all`, { method: "POST", body: "{}" });
  await refresh();
});

// ---------- Renderização: Configurações, Equipe & LGPD ----------
function renderSettings(members) {
  const dash = state.dashboards.find((d) => d.id === state.dashboardId);
  if (!dash) return;
  const admin = ["owner", "admin"].includes(dash.member_role);

  const pf = $("#project-settings-form");
  pf.elements.name.value = dash.name || "";
  pf.elements.currency.value = dash.currency || "BRL";
  pf.elements.timezone.value = dash.timezone || "America/Sao_Paulo";
  pf.elements.attribution_window_days.value = dash.attribution_window_days ?? 30;
  pf.elements.tax_percent.value = ((Number(dash.tax_rate_bps || 0)) / 100).toFixed(2);
  pf.elements.custom_cost_cents.value = dash.custom_cost_cents ?? 0;
  pf.elements.retention_days.value = dash.retention_days ?? 365;
  pf.querySelectorAll("input,select,button").forEach((el) => { el.disabled = !admin; });

  $("#members-table tbody").innerHTML = members.map((m) => `<tr>
    <td><strong>${escapeHtml(m.email)}</strong>${m.name ? ` (${escapeHtml(m.name)})` : ""}</td>
    <td><span class="badge">${escapeHtml(m.role)}</span></td>
    <td>${(admin && m.role !== "owner") ? `<button type="button" class="sm danger rm-member-btn" data-uid="${escapeHtml(m.user_id)}">${escapeHtml(t("btnRemove"))}</button>` : "—"}</td>
  </tr>`).join("");
  $("#members-table tbody").querySelectorAll(".rm-member-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      await api(`/api/dashboards/${state.dashboardId}/members/${b.dataset.uid}`, { method: "DELETE" });
      await refresh();
    });
  });
}

$("#project-settings-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target.elements;
  try {
    await api(`/api/dashboards/${state.dashboardId}`, {
      method: "PATCH",
      body: JSON.stringify({
        name: f.name.value.trim(),
        currency: f.currency.value,
        timezone: f.timezone.value.trim(),
        attribution_window_days: Number(f.attribution_window_days.value),
        tax_rate_bps: Math.round(Number(f.tax_percent.value || 0) * 100),
        custom_cost_cents: Math.round(Number(f.custom_cost_cents.value || 0)),
        retention_days: Number(f.retention_days.value),
      }),
    });
    $("#settings-msg").textContent = "Configurações do projeto atualizadas.";
    await boot();
  } catch (e) {
    $("#settings-msg").textContent = e.message;
  }
});

$("#member-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target.elements;
  try {
    await api(`/api/dashboards/${state.dashboardId}/members`, {
      method: "POST",
      body: JSON.stringify({ email: f.email.value.trim(), role: f.role.value }),
    });
    f.email.value = "";
    $("#member-msg").textContent = "Permissão atualizada.";
    await refresh();
  } catch (e) {
    $("#member-msg").textContent = e.message;
  }
});

$("#change-pwd-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target.elements;
  try {
    await api("/api/auth/change-password", {
      method: "POST",
      body: JSON.stringify({
        current_password: f.current_password.value,
        new_password: f.new_password.value,
      }),
    });
    f.current_password.value = "";
    f.new_password.value = "";
    $("#security-msg").textContent = "Senha alterada e outras sessões encerradas.";
  } catch (e) {
    $("#security-msg").textContent = e.message;
  }
});

$("#btn-revoke-sessions").addEventListener("click", async () => {
  await api("/api/auth/revoke-sessions", { method: "POST", body: "{}" });
  $("#security-msg").textContent = "Outras sessões revogadas.";
});

// LGPD
function readLgpdInputs() {
  const f = $("#lgpd-form").elements;
  return {
    email: f.email.value.trim() || null,
    phone: f.phone.value.trim() || null,
    visitor_id: f.visitor_id.value.trim() || null,
  };
}

$("#btn-lgpd-export").addEventListener("click", async () => {
  const out = $("#lgpd-output");
  out.classList.remove("hidden");
  try {
    const res = await api(`/api/dashboards/${state.dashboardId}/privacy/export`, {
      method: "POST",
      body: JSON.stringify(readLgpdInputs()),
    });
    out.textContent = JSON.stringify(res, null, 2);
  } catch (e) {
    out.textContent = e.message;
  }
});

$("#btn-lgpd-erase").addEventListener("click", async () => {
  const out = $("#lgpd-output");
  out.classList.remove("hidden");
  try {
    const res = await api(`/api/dashboards/${state.dashboardId}/privacy/erase`, {
      method: "POST",
      body: JSON.stringify(readLgpdInputs()),
    });
    out.textContent = JSON.stringify(res, null, 2);
    await refresh();
  } catch (e) {
    out.textContent = e.message;
  }
});

$("#btn-export-workspace").addEventListener("click", () => {
  location.href = `/api/dashboards/${state.dashboardId}/export/full.json`;
});

$("#btn-delete-account").addEventListener("click", async () => {
  const pwd = prompt(state.lang === "en" ? "Confirm your current password to permanently delete your account:" : "Confirme sua senha atual para excluir sua conta permanentemente:");
  if (!pwd) return;
  try {
    await api("/api/account", { method: "DELETE", body: JSON.stringify({ password: pwd }) });
    location.reload();
  } catch (e) {
    alert(e.message);
  }
});

// Controles globais e modal de novo projeto
$("#refresh").addEventListener("click", () => refresh().catch((e) => alert(e.message)));
$("#dashboard-select").addEventListener("change", (ev) => { state.dashboardId = ev.target.value; refresh(); });
$("#filter-platform").addEventListener("change", () => refresh());
$("#filter-campaign").addEventListener("change", () => refresh());
$("#filter-ad").addEventListener("change", () => refresh());

$("#new-dashboard").addEventListener("click", () => $("#new-project-modal").classList.remove("hidden"));
$("#close-project-modal").addEventListener("click", () => $("#new-project-modal").classList.add("hidden"));
$("#new-project-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const fd = new FormData(ev.target);
  const res = await api("/api/dashboards", {
    method: "POST",
    body: JSON.stringify({
      name: fd.get("name"),
      currency: fd.get("currency"),
      timezone: fd.get("timezone"),
    }),
  });
  state.dashboardId = res.dashboard.id;
  $("#new-project-modal").classList.add("hidden");
  ev.target.reset();
  await boot();
});

applyLanguage(state.lang);
boot();
