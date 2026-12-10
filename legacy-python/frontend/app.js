const API_BASE = "/api/v1/mis";
const DEMO_PASS = "wowgoa-mis-2026";

const DEMO_PRESETS = [
  { email: "founder@wowgoa.in", label: "Founder — Aarav Naik (ALL)" },
  { email: "head.online@wowgoa.in", label: "Sales Head — Online (Rhea)" },
  { email: "head.assisted@wowgoa.in", label: "Sales Head — Assisted (Vikram)" },
  { email: "exec1.assisted@wowgoa.in", label: "Executive — Assisted 1 (Neha)" },
  { email: "head.b2b@wowgoa.in", label: "Sales Head — B2B (Meera)" },
  { email: "head.tribe@wowgoa.in", label: "Sales Head — Groups/Tribe (Siddharth)" },
  { email: "marketing@wowgoa.in", label: "Marketing — Priya (Masked PII)" },
  { email: "ops@wowgoa.in", label: "Operations — Suresh" },
  { email: "finance@wowgoa.in", label: "Finance — Deepak" },
  { email: "hr@wowgoa.in", label: "HR & Payroll — Kavita" },
  { email: "it@wowgoa.in", label: "IT Service — Nikhil (Redacted PII)" },
];

let state = {
  token: null,
  user: null,
  activeTab: "dashboard",
  users: [],
  selectedLeadId: null,
};

function fmtInr(paise) {
  const num = Number(paise || 0) / 100;
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(num);
}

function toast(msg, isErr = false) {
  const el = document.getElementById("toastBanner");
  el.textContent = msg;
  el.className = isErr ? "toast error" : "toast";
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add("hidden"), 4200);
}

async function apiFetch(path, opts = {}) {
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  if (state.token) headers["Authorization"] = `Bearer ${state.token}`;
  const res = await fetch(`${API_BASE}${path}`, { ...opts, headers });
  if (!res.ok) {
    let errText = `${res.status} ${res.statusText}`;
    try {
      const data = await res.json();
      if (data.detail) errText = `${res.status}: ${data.detail}`;
    } catch (_) {}
    throw new Error(errText);
  }
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("text/csv")) return res.text();
  return res.json();
}

async function loginAs(email) {
  const data = await apiFetch("/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password: DEMO_PASS }),
  });
  state.token = data.access_token;
  state.user = data.user;
  document.getElementById("activeScopeBanner").textContent =
    `${data.user.full_name} • Role: ${data.user.role} • Division: ${data.user.department_code}`;
  toast(`Signed in as ${data.user.full_name} [${data.user.role}]`);
  await loadUsers();
  await refreshActiveTab();
}

async function loadUsers() {
  try {
    const res = await apiFetch("/auth/users");
    state.users = res.users || [];
    const scUser = document.getElementById("scUserSelect");
    scUser.innerHTML = `<option value="">Division-level Scorecard</option>` +
      state.users.filter((u) => ["EXECUTIVE", "SALES_HEAD"].includes(u.role))
        .map((u) => `<option value="${u.id}">${u.full_name} (${u.department_code})</option>`)
        .join("");
  } catch (_) {}
}

function setupRoleSwitcher() {
  const sel = document.getElementById("quickRoleSelect");
  sel.innerHTML = DEMO_PRESETS.map((p) => `<option value="${p.email}">${p.label}</option>`).join("");
  sel.addEventListener("change", () => loginAs(sel.value));
}

function setupTabs() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      state.activeTab = btn.dataset.tab;
      document.getElementById(`tab-${state.activeTab}`).classList.add("active");
      await refreshActiveTab();
    });
  });
}

async function refreshActiveTab() {
  const t = state.activeTab;
  if (t === "dashboard") await loadDashboard();
  else if (t === "crm") await loadCrm();
  else if (t === "online") await loadOnlineMarketing();
  else if (t === "b2b_tribe") await loadB2bAndTribe();
  else if (t === "finance") await loadFinance();
  else if (t === "kpis") await loadKpis();
  else if (t === "ops") await loadOps();
}

// ---------------- TAB 1: DASHBOARD ----------------
async function loadDashboard() {
  const divEl = document.getElementById("dashDivision");
  if (state.user && ["SALES_HEAD", "EXECUTIVE"].includes(state.user.role)) {
    divEl.value = state.user.department_code;
  }
  const div = divEl.value;
  const range = document.getElementById("dashRange").value;
  const basis = document.getElementById("dashBasis").value;
  const city = document.getElementById("dashCity").value.trim();
  const qs = new URLSearchParams({ range_preset: range, date_basis: basis });
  if (city) qs.set("city", city);

  try {
    const data = await apiFetch(`/dashboards/${div}?${qs.toString()}`);
    document.getElementById("syncPill").textContent = `Last Sync: ${data.last_sync_at_utc || "Live"}`;
    document.getElementById("unattributedSpendLabel").textContent = fmtInr(data.tiles.unattributed_ad_spend_paise);
    document.getElementById("dashMarginBadge").textContent =
      `Provisional: ${data.tiles.provisional_facts_count} | Final: ${data.tiles.final_facts_count}`;

    const t = data.tiles;
    const tileSpecs = [
      ["Total Leads", t.leads, `Qualified: ${t.qualified_opportunities} • Won: ${t.won_opportunities}`],
      ["Confirmed / Fulfilled", `${t.confirmed_bookings} / ${t.fulfilled_bookings}`, `Cancellations: ${t.cancellations}`],
      ["Net GBV (Ex-Tax)", fmtInr(t.net_gbv_paise), `${data.date_basis} (${data.window_ist.start}..${data.window_ist.end})`],
      ["Recognised Revenue", fmtInr(t.recognised_revenue_paise), "Agency commission + Principal package"],
      ["Contribution C1", fmtInr(t.contribution_c1_paise), "Rev − Direct − Gateway − Discount − Var"],
      ["Contribution C2", fmtInr(t.contribution_c2_paise), "C1 − Allocated Acquisition Cost"],
      ["Collected Cash", fmtInr(t.collected_cash_paise), `Receipts net of refunds & chargebacks`],
      ["Receivables", fmtInr(t.receivables_paise), "Contractual due − applied receipts"],
      ["Refunds & Chargebacks", fmtInr(t.refunds_paise + t.chargebacks_paise), `Refunds: ${fmtInr(t.refunds_paise)}`],
      ["Operating Profit", fmtInr(t.operating_profit_paise), "C2 − Operating OH & Sales Cost"],
      ["Pipeline Forecast", fmtInr(t.forecast_contribution_paise), `Open Pipeline: ${fmtInr(t.pipeline_value_paise)}`],
      ["Total Ad Spend", fmtInr(t.total_ad_spend_paise), `Unattributed: ${fmtInr(t.unattributed_ad_spend_paise)}`],
    ];
    document.getElementById("dashTiles").innerHTML = tileSpecs
      .map(
        ([lbl, val, sub]) => `
        <div class="kpi-tile">
          <div class="kpi-label">${lbl}</div>
          <div class="kpi-val">${val}</div>
          <div class="kpi-sub">${sub}</div>
        </div>`
      )
      .join("");

    document.querySelector("#tblDivBreakdown tbody").innerHTML =
      data.division_breakdown
        .map(
          (r) => `
        <tr>
          <td><strong>${r.department_code}</strong></td>
          <td>${r.bookings_count}</td>
          <td>${fmtInr(r.net_gbv_paise)}</td>
          <td>${fmtInr(r.recognised_revenue_paise)}</td>
          <td>${fmtInr(r.c1_paise)}</td>
          <td>${fmtInr(r.c2_paise)}</td>
        </tr>`
        )
        .join("") || `<tr><td colspan="6" class="muted">No ledger rows in selected scope</td></tr>`;

    document.getElementById("drillCount").textContent = `${data.drilldown.length} permitted records`;
    document.querySelector("#tblDrilldown tbody").innerHTML =
      data.drilldown
        .map(
          (r) => `
        <tr>
          <td><code>${r.external_booking_id}</code></td>
          <td><span class="badge badge-info">${r.department_code}</span></td>
          <td>${r.customer_name || "—"}<div class="muted">${r.primary_phone_e164 || r.primary_email || ""}</div></td>
          <td>${r.product_code} <span class="muted">(${r.city})</span></td>
          <td>${r.fulfilment_status}</td>
          <td>${r.payment_status}</td>
          <td>${fmtInr(r.net_gbv_paise)}</td>
          <td>${fmtInr(r.recognised_revenue_paise)}</td>
          <td>${fmtInr(r.c1_paise)}</td>
          <td>${fmtInr(r.c2_paise)}</td>
        </tr>`
        )
        .join("") || `<tr><td colspan="10" class="muted">No records</td></tr>`;
  } catch (err) {
    document.getElementById("dashTiles").innerHTML = `<div class="card"><span class="badge badge-err">RBAC Scope Restriction</span> ${err.message}</div>`;
    document.querySelector("#tblDivBreakdown tbody").innerHTML = "";
    document.querySelector("#tblDrilldown tbody").innerHTML = "";
  }
}

// ---------------- TAB 2: CRM & QUOTES ----------------
async function loadCrm() {
  const dept = document.getElementById("crmFilterDept").value;
  const qs = dept ? `?department=${encodeURIComponent(dept)}&limit=100` : "?limit=100";
  try {
    const res = await apiFetch(`/leads${qs}`);
    const stages = ["NEW", "ASSIGNED", "CONTACTED", "QUALIFIED", "QUOTED", "NEGOTIATION", "PAYMENT_PENDING", "WON", "DEFERRED", "LOST"];
    const byStage = Object.fromEntries(stages.map((s) => [s, []]));
    (res.items || []).forEach((it) => {
      if (!byStage[it.stage]) byStage[it.stage] = [];
      byStage[it.stage].push(it);
    });

    document.getElementById("kanbanBoard").innerHTML = stages
      .map(
        (st) => `
      <div class="kanban-col">
        <div class="kanban-col-head"><span>${st}</span><span>${byStage[st].length}</span></div>
        ${byStage[st]
          .map(
            (o) => `
          <div class="lead-card" onclick="openLeadDetail('${o.id}')">
            <div class="lead-card-title">${o.customer_name} • ${o.product_code}</div>
            <div class="lead-card-meta">${o.department_code} • ${o.travel_start_date} (${o.pax_count} pax)</div>
            <div class="lead-card-meta">Owner: ${o.owner_name || "Unassigned"} • ${fmtInr(o.estimated_value_paise)}</div>
            <div class="lead-card-meta">
              ${o.sla?.responded_by_human ? `<span class="badge badge-ok">Human Replied</span>` : `<span class="badge badge-warn">SLA ${o.sla?.staffed_minutes_elapsed ?? 0}m</span>`}
              ${o.is_review_queue ? `<span class="badge badge-err">Review</span>` : ""}
            </div>
          </div>`
          )
          .join("")}
      </div>`
      )
      .join("");
  } catch (err) {
    document.getElementById("kanbanBoard").innerHTML = `<div class="card"><span class="badge badge-err">Access Restricted</span> ${err.message}</div>`;
  }
}

window.openLeadDetail = async function (oppId) {
  state.selectedLeadId = oppId;
  try {
    const d = await apiFetch(`/leads/${oppId}`);
    document.getElementById("leadDetailCard").classList.remove("hidden");
    document.getElementById("leadDetailTitle").textContent = `${d.customer_name} — ${d.product_code} [${d.stage}] (v${d.version})`;

    const quotesHtml = (d.quotes || [])
      .map((q) => {
        const lv = q.versions[0];
        return `
        <div class="mini-item">
          <strong>${q.quote_number}</strong> • Status: <span class="badge badge-info">${q.status}</span> •
          v${lv.version_number} (${lv.availability_status}) • Total: ${fmtInr(lv.total_paise)} • Margin: ${(lv.margin_bps / 100).toFixed(2)}%
          ${lv.requires_approval ? `<span class="badge badge-warn">Approval: ${lv.approval_reason}</span>` : ""}
          <div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;">
            ${q.status === "APPROVAL_REQUIRED" ? `<button class="btn btn-secondary btn-xs" onclick="approveQuote('${q.id}', ${lv.version_number})">Approve Quote</button>` : ""}
            ${q.status !== "ACCEPTED" ? `<button class="btn btn-primary btn-xs" onclick="acceptQuote('${q.id}', ${lv.version_number})">Accept → Create Portal Booking</button>` : ""}
          </div>
        </div>`;
      })
      .join("");

    document.getElementById("leadDetailBody").innerHTML = `
      <div class="split-2">
        <div>
          <p><strong>Department:</strong> ${d.department_code} | <strong>Owner:</strong> ${d.owner_name || "Unassigned"} | <strong>Travel Dates:</strong> ${d.travel_start_date} → ${d.travel_end_date}</p>
          <p><strong>Phone:</strong> ${d.primary_phone_e164 || "—"} | <strong>Email:</strong> ${d.primary_email || "—"} | <strong>Acquisition:</strong> ${d.acquisition_source}</p>
          <p><strong>SLA Status:</strong> ${d.sla.staffed_minutes_elapsed} staffed min elapsed (Target ${d.sla.first_response_sla_minutes}m) • Human Response: ${d.sla.responded_by_human ? "YES" : "NO (Auto-ack does not count)"}</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0;">
            <button class="btn btn-secondary btn-xs" onclick="logHumanCall('${d.id}')">+ Log Human Call</button>
            <button class="btn btn-secondary btn-xs" onclick="transitionOpp('${d.id}', 'QUALIFIED', ${d.version})">Mark QUALIFIED</button>
            <button class="btn btn-secondary btn-xs" onclick="deferOpp('${d.id}', ${d.version})">Defer (Requires Date)</button>
            <button class="btn btn-outline btn-xs" onclick="assignOpp('${d.id}', ${d.version})">Auto-Assign / Transfer</button>
          </div>
          <h4>Activities & Stage History</h4>
          <div class="scroll-box">
            ${(d.activities || []).map((a) => `<div class="mini-item"><strong>${a.activity_type}</strong> (Human=${a.counts_as_human_response ? "YES" : "NO"}) — ${a.summary} <span class="muted">${a.occurred_at_utc}</span></div>`).join("")}
            ${(d.stage_history || []).map((s) => `<div class="mini-item">Stage: ${s.from_stage || "START"} → <strong>${s.to_stage}</strong> (${s.reason || ""})</div>`).join("")}
          </div>
        </div>
        <div>
          <h4>Quotations (${(d.quotes || []).length})</h4>
          <div class="scroll-box" style="margin-bottom:10px;">${quotesHtml || `<div class="muted">No quotes yet</div>`}</div>
          <h4>Create New Versioned Quote</h4>
          <form onsubmit="submitQuickQuote(event, '${d.id}')" class="form-grid-1">
            <input name="product_name" value="${d.requirement_summary}" required />
            <div style="display:flex;gap:6px;">
              <input name="rate_inr" type="number" value="20000" placeholder="Ex-tax INR" required />
              <input name="cost_inr" type="number" value="17000" placeholder="Vendor cost INR" required />
              <input name="discount_inr" type="number" value="0" placeholder="Discount INR" />
            </div>
            <div style="display:flex;gap:6px;">
              <select name="accounting_model"><option value="AGENCY">AGENCY</option><option value="PRINCIPAL">PRINCIPAL</option></select>
              <select name="availability_status"><option value="CONFIRMED_AVAILABILITY">CONFIRMED_AVAILABILITY</option><option value="ESTIMATE">ESTIMATE</option></select>
              <select name="payment_mode"><option value="PREPAID">PREPAID</option><option value="CREDIT">CREDIT (Requires Approval)</option></select>
            </div>
            <button class="btn btn-primary btn-sm" type="submit">Create Versioned Quote</button>
          </form>
        </div>
      </div>
    `;
  } catch (err) {
    toast(err.message, true);
  }
};

window.logHumanCall = async function (oppId) {
  try {
    await apiFetch(`/leads/${oppId}/activities`, {
      method: "POST",
      body: JSON.stringify({ activity_type: "CALL", summary: "Spoke with customer & verified preferences", contact_result: "CONNECTED" }),
    });
    toast("Human call logged — SLA first response satisfied!");
    await openLeadDetail(oppId);
    await loadCrm();
  } catch (err) { toast(err.message, true); }
};

window.transitionOpp = async function (oppId, toStage, version) {
  try {
    await apiFetch(`/leads/${oppId}/transition`, {
      method: "POST",
      body: JSON.stringify({ to_stage: toStage, reason: "Updated from CRM Kanban", expected_version: version }),
    });
    toast(`Moved to ${toStage}`);
    await openLeadDetail(oppId);
    await loadCrm();
  } catch (err) { toast(err.message, true); }
};

window.deferOpp = async function (oppId, version) {
  const reopen = prompt("Enter mandatory reopening date (YYYY-MM-DD):", "2026-12-15");
  if (!reopen) return;
  try {
    await apiFetch(`/leads/${oppId}/transition`, {
      method: "POST",
      body: JSON.stringify({ to_stage: "DEFERRED", reason: "Customer deferred travel", reopen_at_utc: `${reopen}T09:00:00Z`, expected_version: version }),
    });
    toast("Deferred with scheduled reopening date");
    await openLeadDetail(oppId);
    await loadCrm();
  } catch (err) { toast(err.message, true); }
};

window.assignOpp = async function (oppId, version) {
  try {
    await apiFetch(`/leads/${oppId}/assign`, {
      method: "POST",
      body: JSON.stringify({ reason: "Manual/Round-robin assignment", expected_version: version, authorized_transfer: true }),
    });
    toast("Owner assigned atomically");
    await openLeadDetail(oppId);
    await loadCrm();
  } catch (err) { toast(err.message, true); }
};

window.submitQuickQuote = async function (e, oppId) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const rateP = Math.round(Number(fd.get("rate_inr")) * 100);
  const costP = Math.round(Number(fd.get("cost_inr")) * 100);
  const discP = Math.round(Number(fd.get("discount_inr") || 0) * 100);
  const validUntil = new Date(Date.now() + 7 * 86400 * 1000).toISOString().slice(0, 19) + "Z";
  try {
    await apiFetch(`/opportunities/${oppId}/quotes`, {
      method: "POST",
      body: JSON.stringify({
        availability_status: fd.get("availability_status"),
        discount_paise: discP,
        payment_mode: fd.get("payment_mode"),
        valid_until_utc: validUntil,
        items: [{
          product_code: "GOA-PKG",
          product_name: fd.get("product_name"),
          accounting_model: fd.get("accounting_model"),
          quantity: 1,
          unit_rate_paise: rateP,
          tax_paise: Math.round(rateP * 0.12),
          vendor_cost_paise: costP,
        }],
      }),
    });
    toast("Quote version created!");
    await openLeadDetail(oppId);
    await loadCrm();
  } catch (err) { toast(err.message, true); }
};

window.approveQuote = async function (quoteId, ver) {
  try {
    await apiFetch(`/quotes/${quoteId}/approve`, { method: "POST", body: JSON.stringify({ version_number: ver }) });
    toast("Quote approved!");
    if (state.selectedLeadId) await openLeadDetail(state.selectedLeadId);
  } catch (err) { toast(err.message, true); }
};

window.acceptQuote = async function (quoteId, ver) {
  try {
    const res = await apiFetch(`/quotes/${quoteId}/accept`, { method: "POST", body: JSON.stringify({ version_number: ver }) });
    toast(`Booking created: ${res.bookings[0].external_booking_id}`);
    if (state.selectedLeadId) await openLeadDetail(state.selectedLeadId);
    await loadCrm();
  } catch (err) { toast(err.message, true); }
};

// ---------------- TAB 3: ONLINE & MARKETING ----------------
async function loadOnlineMarketing() {
  try {
    const res = await apiFetch("/marketing/campaigns");
    document.querySelector("#tblCampaigns tbody").innerHTML = (res.campaigns || [])
      .map(
        (c) => `
      <tr>
        <td><strong>${c.name}</strong><div class="muted">${c.external_campaign_id}</div></td>
        <td>${c.platform}</td>
        <td>${fmtInr(c.total_spend_paise)}</td>
        <td>${c.total_clicks}</td>
        <td>${fmtInr(c.attributed_gbv_paise)}</td>
        <td>${c.roas !== null ? `${c.roas}x` : "—"}</td>
        <td>${c.margin_roas !== null ? `${c.margin_roas}x` : "—"}</td>
        <td>${c.paid_media_cac_paise !== null ? fmtInr(c.paid_media_cac_paise) : "—"}</td>
      </tr>`
      )
      .join("");
    document.querySelector("#tblConvExports tbody").innerHTML = (res.conversion_exports || [])
      .map(
        (ex) => `
      <tr>
        <td><strong>${ex.platform}</strong></td>
        <td>${ex.event_name}</td>
        <td><code>${ex.transaction_id}</code></td>
        <td><code>${ex.event_id}</code></td>
        <td>${fmtInr(ex.value_paise)}</td>
        <td>${ex.click_id || "—"}</td>
        <td><span class="badge ${ex.status === "EXPORTED" ? "badge-ok" : "badge-warn"}">${ex.status}</span></td>
        <td class="muted">${ex.exported_at_utc}</td>
      </tr>`
      )
      .join("") || `<tr><td colspan="8" class="muted">No conversion exports yet</td></tr>`;
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------------- TAB 4: B2B & TRIBE ----------------
async function loadB2bAndTribe() {
  try {
    const b2b = await apiFetch("/workspaces/b2b");
    document.querySelector("#tblAgencies tbody").innerHTML = (b2b.agencies || [])
      .map(
        (a) => `
      <tr>
        <td><strong>${a.name}</strong><div class="muted">${a.city} • ${a.contact_name || ""}</div></td>
        <td><span class="badge ${a.verification_status === "verified" ? "badge-ok" : "badge-warn"}">${a.verification_status}</span></td>
        <td>${((a.contracted_commission_bps || 0) / 100).toFixed(2)}%</td>
        <td>${a.completed_bookings}</td>
        <td>${fmtInr(a.total_gbv_paise)}</td>
        <td>${fmtInr(a.credit_limit_paise)}</td>
        <td>${a.verification_status !== "verified" ? `<button class="btn btn-primary btn-xs" onclick="verifyAgency('${a.id}')">Verify</button>` : "Verified"}</td>
      </tr>`
      )
      .join("");
  } catch (err) {
    document.querySelector("#tblAgencies tbody").innerHTML = `<tr><td colspan="7" class="muted">${err.message}</td></tr>`;
  }

  try {
    const trb = await apiFetch("/workspaces/tribe");
    document.querySelector("#tblDepartures tbody").innerHTML = (trb.departures || [])
      .map(
        (d) => `
      <tr>
        <td><code>${d.code}</code></td>
        <td><strong>${d.title}</strong></td>
        <td>${d.departure_date} → ${d.return_date}</td>
        <td>${d.captain_name || "—"}</td>
        <td>${d.paid_confirmed_seats} / ${d.sellable_capacity}</td>
        <td><strong>${d.occupancy_pct}%</strong></td>
        <td>${fmtInr(d.gbv_paise)}</td>
        <td>${fmtInr(d.c1_paise)}</td>
        <td><span class="badge badge-info">${d.status}</span></td>
      </tr>`
      )
      .join("");
    document.querySelector("#tblGroups tbody").innerHTML = (trb.group_opportunities || [])
      .map(
        (g) => `
      <tr>
        <td>${g.corporate_name || "Direct Group"}</td>
        <td>${g.requirement_summary}</td>
        <td>${g.travel_start_date}</td>
        <td>${g.group_size} pax</td>
        <td>${g.room_blocks} rooms</td>
        <td>${fmtInr(g.estimated_value_paise)}</td>
        <td><span class="badge badge-info">${g.stage}</span></td>
      </tr>`
      )
      .join("");
  } catch (err) {
    document.querySelector("#tblDepartures tbody").innerHTML = `<tr><td colspan="9" class="muted">${err.message}</td></tr>`;
  }
}

window.verifyAgency = async function (accountId) {
  try {
    await apiFetch(`/workspaces/b2b/agencies/${accountId}/verify`, { method: "POST" });
    toast("B2B Agency verified!");
    await loadB2bAndTribe();
  } catch (err) { toast(err.message, true); }
};

// ---------------- TAB 5: FINANCE & ATTRIBUTION ----------------
async function loadFinance() {
  try {
    const ex = await apiFetch("/finance/exceptions");
    const items = ex.payment_exceptions || [];
    const cb = ex.chargebacks || [];
    document.getElementById("financeExceptionsBody").innerHTML =
      items.map((p) => `<div class="mini-item"><strong>${p.external_booking_id}</strong> • ${fmtInr(p.amount_paise)} • <span class="badge badge-err">${p.reconciliation_note}</span> <button class="btn btn-primary btn-xs" onclick="resolvePayEx('${p.id}')">Resolve</button></div>`).join("") +
      cb.map((c) => `<div class="mini-item"><span class="badge badge-err">CHARGEBACK</span> ${c.external_booking_id} • ${fmtInr(c.amount_paise)} • ${c.reason}</div>`).join("") ||
      `<div class="muted">Zero open reconciliation exceptions!</div>`;
  } catch (err) {
    document.getElementById("financeExceptionsBody").innerHTML = `<div class="muted">${err.message}</div>`;
  }

  try {
    const pend = await apiFetch("/attribution/pending");
    document.getElementById("attrPendingBody").innerHTML =
      (pend.items || [])
        .map((a) => {
          const req = JSON.parse(a.pending_change_json);
          return `
          <div class="mini-item">
            <strong>${a.external_booking_id}</strong>: ${a.department_code} → <strong>${req.requested_department_code}</strong>
            <div class="muted">Reason: ${req.reason}</div>
            <div style="margin-top:6px;display:flex;gap:6px;">
              <button class="btn btn-primary btn-xs" onclick="decideAttr('${a.booking_id}', true, ${a.version})">Approve</button>
              <button class="btn btn-danger btn-xs" onclick="decideAttr('${a.booking_id}', false, ${a.version})">Reject</button>
            </div>
          </div>`;
        })
        .join("") || `<div class="muted">No pending attribution change requests</div>`;
  } catch (err) {
    document.getElementById("attrPendingBody").innerHTML = `<div class="muted">${err.message}</div>`;
  }

  try {
    const bks = await apiFetch("/bookings");
    document.querySelector("#tblBookingsFinance tbody").innerHTML = (bks.items || [])
      .map(
        (b) => `
      <tr>
        <td><code>${b.external_booking_id}</code></td>
        <td>${b.attributed_department || b.department_code} / <span class="muted">${b.accounting_model}</span></td>
        <td>${b.fulfilment_status}</td>
        <td>${b.payment_status}</td>
        <td><span class="badge ${b.reconciliation_status === "matched" ? "badge-ok" : "badge-warn"}">${b.reconciliation_status}</span></td>
        <td>${fmtInr(b.ex_tax_gbv_paise)}</td>
        <td>${fmtInr(b.ledger_c1_paise)} / ${fmtInr(b.ledger_c2_paise)}</td>
        <td>${b.attribution_locked ? "Locked" : "Open"}</td>
        <td style="display:flex;gap:4px;flex-wrap:wrap;">
          ${b.fulfilment_status === "confirmed" ? `<button class="btn btn-primary btn-xs" onclick="fulfilBk('${b.id}')">Fulfil</button>` : ""}
          ${b.fulfilment_status !== "cancelled" ? `<button class="btn btn-danger btn-xs" onclick="cancelBk('${b.id}')">Cancel</button>` : ""}
          <button class="btn btn-secondary btn-xs" onclick="reqAttr('${b.id}')">Req Attr Change</button>
        </td>
      </tr>`
      )
      .join("");
  } catch (err) {
    document.querySelector("#tblBookingsFinance tbody").innerHTML = `<tr><td colspan="9" class="muted">${err.message}</td></tr>`;
  }

  try {
    const led = await apiFetch("/finance/ledger");
    document.querySelector("#tblLedgerFacts tbody").innerHTML = (led.facts || [])
      .map(
        (f) => `
      <tr>
        <td><code>${f.external_booking_id}</code></td>
        <td>${f.fact_type}</td>
        <td><span class="badge ${f.margin_status === "final" ? "badge-ok" : "badge-warn"}">${f.margin_status}</span></td>
        <td>${f.department_code}</td>
        <td>${f.booked_date_ist}</td>
        <td>${fmtInr(f.net_gbv_paise)}</td>
        <td>${fmtInr(f.recognised_revenue_paise)}</td>
        <td>${fmtInr(f.c1_paise)}</td>
        <td>${fmtInr(f.c2_paise)}</td>
        <td>${f.eligible_for_incentive ? "YES" : "NO"}</td>
      </tr>`
      )
      .join("");
  } catch (err) {
    document.querySelector("#tblLedgerFacts tbody").innerHTML = `<tr><td colspan="10" class="muted">${err.message}</td></tr>`;
  }
}

window.resolvePayEx = async function (payId) {
  try {
    await apiFetch(`/finance/exceptions/${payId}/resolve`, {
      method: "POST",
      body: JSON.stringify({ resolution_note: "Verified by Finance Controller", new_status: "matched" }),
    });
    toast("Payment exception matched");
    await loadFinance();
  } catch (err) { toast(err.message, true); }
};

window.fulfilBk = async function (id) {
  try {
    await apiFetch(`/bookings/${id}/fulfil`, { method: "POST" });
    toast("Booking fulfilled — contribution now incentive-eligible!");
    await loadFinance();
  } catch (err) { toast(err.message, true); }
};

window.cancelBk = async function (id) {
  const reason = prompt("Cancellation reason:", "Guest cancelled trip");
  if (!reason) return;
  try {
    await apiFetch(`/bookings/${id}/cancel`, { method: "POST", body: JSON.stringify({ reason }) });
    toast("Booking cancelled — negative reversal posted preserving original owner!");
    await loadFinance();
  } catch (err) { toast(err.message, true); }
};

window.reqAttr = async function (bookingId) {
  const dept = prompt("Target division (ONLINE / ASSISTED / B2B / GROUPS_MICE_TRIBE):", "ASSISTED");
  if (!dept) return;
  const reason = prompt("Audit reason for attribution change:", "Assisted executive closed customer over call");
  if (!reason) return;
  try {
    await apiFetch(`/attribution/${bookingId}/request-change`, {
      method: "POST",
      body: JSON.stringify({ requested_department_code: dept, requested_conversion_method: "VERIFIED_ASSISTED", reason }),
    });
    toast("Attribution change requested (Maker step logged)");
    await loadFinance();
  } catch (err) { toast(err.message, true); }
};

window.decideAttr = async function (bookingId, approve, version) {
  try {
    await apiFetch(`/attribution/${bookingId}/decide`, {
      method: "POST",
      body: JSON.stringify({ approve, decision_notes: approve ? "Approved by checker" : "Rejected", expected_version: version }),
    });
    toast(approve ? "Attribution change approved & ledger reallocated" : "Attribution change rejected");
    await loadFinance();
  } catch (err) { toast(err.message, true); }
};

// ---------------- TAB 6: KPIS & INCENTIVES ----------------
async function loadKpis() {
  const nowPeriod = new Date().toISOString().slice(0, 7);
  if (!document.getElementById("scPeriod").value) document.getElementById("scPeriod").value = nowPeriod;

  try {
    const sc = await apiFetch("/scorecards");
    document.getElementById("scorecardsList").innerHTML = (sc.items || [])
      .map(
        (s) => `
      <div class="mini-item" style="margin-bottom:8px;">
        <strong>${s.period} • ${s.department_code} • ${s.user_name || "Division Aggregate"} (v${s.version})</strong>
        — Div: <strong>${s.division_score}</strong> | Final: <strong>${s.final_score}</strong> | P3 Multiplier: <strong>${s.p3_multiplier}x</strong>
        <div class="muted" style="margin-top:4px;">
          ${(s.metrics_snapshot || []).map((m) => `${m.metric_code}: ${m.status === "PENDING" ? "PENDING" : `${m.actual_value}/${m.target_value} (${m.score})`}`).join(" • ")}
        </div>
      </div>`
      )
      .join("") || `<div class="muted">No closed scorecards yet</div>`;
  } catch (err) {
    document.getElementById("scorecardsList").innerHTML = `<div class="muted">${err.message}</div>`;
  }

  try {
    const inc = await apiFetch("/incentives");
    document.querySelector("#tblIncentives tbody").innerHTML = (inc.items || [])
      .map(
        (r) => `
      <tr>
        <td><strong>${r.user_name}</strong></td>
        <td>${r.period} / ${r.department_code}</td>
        <td>${r.final_score}</td>
        <td>${r.multiplier}x</td>
        <td>${fmtInr(r.target_p3_paise)}</td>
        <td><strong>${fmtInr(r.net_payable_paise)}</strong></td>
        <td><span class="badge badge-info">${r.payroll_status}</span></td>
        <td style="display:flex;gap:4px;flex-wrap:wrap;">
          <button class="btn btn-secondary btn-xs" onclick="actIncentive('${r.id}', 'FINANCE_VERIFY')">Finance Verify</button>
          <button class="btn btn-secondary btn-xs" onclick="actIncentive('${r.id}', 'HR_PREPARE')">HR Prepare</button>
          <button class="btn btn-primary btn-xs" onclick="actIncentive('${r.id}', 'APPROVE')">Founder Approve</button>
          <button class="btn btn-outline btn-xs" onclick="actIncentive('${r.id}', 'EXPORT')">Mark Exported</button>
          <button class="btn btn-danger btn-xs" onclick="disputeIncentive('${r.id}')">Dispute</button>
        </td>
      </tr>`
      )
      .join("") || `<tr><td colspan="8" class="muted">No incentive runs</td></tr>`;
  } catch (err) {
    document.querySelector("#tblIncentives tbody").innerHTML = `<tr><td colspan="8" class="muted">${err.message}</td></tr>`;
  }
}

window.actIncentive = async function (id, action) {
  try {
    await apiFetch(`/incentives/${id}/approve`, { method: "POST", body: JSON.stringify({ action }) });
    toast(`Incentive updated: ${action}`);
    await loadKpis();
  } catch (err) { toast(err.message, true); }
};

window.disputeIncentive = async function (id) {
  const reason = prompt("Dispute reason:", "Verify cancelled reversal timing");
  if (!reason) return;
  try {
    await apiFetch(`/incentives/${id}/approve`, { method: "POST", body: JSON.stringify({ action: "DISPUTE", reason }) });
    toast("Dispute recorded");
    await loadKpis();
  } catch (err) { toast(err.message, true); }
};

// ---------------- TAB 7: OPS, OUTBOX & AUDIT ----------------
async function loadOps() {
  try {
    const al = await apiFetch("/ops/alerts");
    document.getElementById("alertsList").innerHTML = (al.items || [])
      .map((a) => `<div class="mini-item"><span class="badge badge-warn">${a.alert_type}</span> <strong>${a.title}</strong> — ${a.message} <span class="muted">(${a.created_at_utc})</span></div>`)
      .join("") || `<div class="muted">No alerts</div>`;
  } catch (err) {
    document.getElementById("alertsList").innerHTML = `<div class="muted">${err.message}</div>`;
  }

  try {
    const ob = await apiFetch("/ops/outbox");
    document.getElementById("outboxList").innerHTML = (ob.outbox || [])
      .map((o) => `<div class="mini-item"><span class="badge ${o.status === "DELIVERED" ? "badge-ok" : "badge-warn"}">${o.status}</span> <strong>${o.event_type}</strong> (${o.aggregate_type}) • retries=${o.retry_count}</div>`)
      .join("");
  } catch (err) {
    document.getElementById("outboxList").innerHTML = `<div class="muted">${err.message}</div>`;
  }

  try {
    const au = await apiFetch("/ops/audit-logs?limit=50");
    document.querySelector("#tblAudit tbody").innerHTML = (au.items || [])
      .map(
        (x) => `
      <tr>
        <td class="muted">${x.created_at_utc}</td>
        <td>${x.actor_role || "SYSTEM"}</td>
        <td><strong>${x.action}</strong></td>
        <td>${x.entity_type} <code>${String(x.entity_id).slice(0, 8)}</code></td>
        <td>${x.reason || "—"}</td>
        <td class="muted">${String(x.correlation_id || "").slice(0, 12)}</td>
      </tr>`
      )
      .join("");
  } catch (err) {
    document.querySelector("#tblAudit tbody").innerHTML = `<tr><td colspan="6" class="muted">${err.message}</td></tr>`;
  }
}

// ---------------- EVENT BINDINGS ----------------
function bindEvents() {
  document.getElementById("btnRefreshAll").addEventListener("click", refreshActiveTab);
  document.getElementById("btnLoadDash").addEventListener("click", loadDashboard);
  document.getElementById("crmFilterDept").addEventListener("change", loadCrm);
  document.getElementById("btnRefreshFinance").addEventListener("click", loadFinance);
  document.getElementById("btnToggleNewLead").addEventListener("click", () => {
    document.getElementById("newLeadCard").classList.toggle("hidden");
  });
  document.getElementById("btnCloseNewLead").addEventListener("click", () => {
    document.getElementById("newLeadCard").classList.add("hidden");
  });
  document.getElementById("btnCloseLeadDetail").addEventListener("click", () => {
    document.getElementById("leadDetailCard").classList.add("hidden");
  });

  // Set default dates on forms
  const today = new Date();
  const plus7 = new Date(today.getTime() + 7 * 86400000).toISOString().slice(0, 10);
  const plus10 = new Date(today.getTime() + 10 * 86400000).toISOString().slice(0, 10);
  document.querySelector('#formNewLead [name="travel_start_date"]').value = plus7;
  document.querySelector('#formNewLead [name="travel_end_date"]').value = plus10;
  document.querySelector('#formAdSpend [name="spend_date_ist"]').value = today.toISOString().slice(0, 10);

  document.getElementById("formNewLead").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const ch = fd.get("source_channel");
    const cat = fd.get("product_category");
    try {
      const res = await apiFetch("/leads", {
        method: "POST",
        body: JSON.stringify({
          full_name: fd.get("full_name"),
          phone: fd.get("phone") || null,
          email: fd.get("email") || null,
          city: fd.get("city"),
          product_code: fd.get("product_code"),
          product_category: cat,
          travel_start_date: fd.get("travel_start_date"),
          travel_end_date: fd.get("travel_end_date"),
          pax_count: Number(fd.get("pax_count") || 2),
          budget_paise: Math.round(Number(fd.get("budget_inr") || 0) * 100),
          source_channel: ch,
          requirement_summary: fd.get("requirement_summary"),
          is_tribe: cat === "TRIBE",
          is_group: ["MICE", "CORPORATE"].includes(cat),
          self_service: ch === "PORTAL_SELF_SERVICE",
          explicit_unknown: ch === "UNKNOWN_PARTNER",
        }),
      });
      toast(`Ingested! Routed to ${res.opportunity.department_code} (Stage: ${res.opportunity.stage})`);
      document.getElementById("newLeadCard").classList.add("hidden");
      await loadCrm();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById("formAdSpend").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await apiFetch("/marketing/ad-spend", {
        method: "POST",
        body: JSON.stringify({
          external_campaign_id: fd.get("external_campaign_id"),
          spend_date_ist: fd.get("spend_date_ist"),
          amount_paise: Math.round(Number(fd.get("amount_inr")) * 100),
          impressions: Number(fd.get("impressions") || 0),
          clicks: Number(fd.get("clicks") || 0),
        }),
      });
      toast("Daily ad spend imported");
      await loadOnlineMarketing();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById("formNewAgency").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await apiFetch("/workspaces/b2b/agencies", {
        method: "POST",
        body: JSON.stringify({
          name: fd.get("name"),
          account_type: fd.get("account_type"),
          city: fd.get("city"),
          contact_name: fd.get("contact_name"),
          phone: fd.get("phone"),
          email: fd.get("email"),
          credit_limit_paise: Math.round(Number(fd.get("credit_limit_inr") || 0) * 100),
        }),
      });
      toast("Partner account onboarded (Pending verification)");
      await loadB2bAndTribe();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById("formCloseScorecard").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const res = await apiFetch("/scorecards/close", {
        method: "POST",
        body: JSON.stringify({
          period: fd.get("period"),
          department_code: fd.get("department_code"),
          user_id: fd.get("user_id") || null,
          company_score: Number(fd.get("company_score")),
          cooperation_score: Number(fd.get("cooperation_score")),
        }),
      });
      toast(`Month closed! Final Score=${res.final_score}, P3 Multiplier=${res.p3_multiplier}x`);
      await loadKpis();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById("btnExportCsv").addEventListener("click", async () => {
    try {
      const div = document.getElementById("dashDivision").value;
      const csvText = await apiFetch(`/reports/export?division=${div}`);
      const blob = new Blob([csvText], { type: "text/csv" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `wowgoa_mis_${div.toLowerCase()}.csv`;
      a.click();
      toast("Exported scoped CSV report");
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById("btnExportPayroll").addEventListener("click", async () => {
    try {
      const csvText = await apiFetch("/incentives/export");
      const blob = new Blob([csvText], { type: "text/csv" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "wowgoa_p3_payroll_export.csv";
      a.click();
      toast("Exported approved P3 payroll CSV");
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById("btnRunSweep").addEventListener("click", async () => {
    try {
      const res = await apiFetch("/ops/automation/sweep", { method: "POST" });
      toast(`P1 Sweep finished: ${res.alerts_created} alerts generated`);
      await loadOps();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById("btnDispatchOutbox").addEventListener("click", async () => {
    try {
      const res = await apiFetch("/ops/outbox/dispatch", { method: "POST", body: "{}" });
      toast(`Outbox dispatched: ${res.delivered} delivered, ${res.dead_lettered} DLQ`);
      await loadOps();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById("btnReplayDlq").addEventListener("click", async () => {
    try {
      const res = await apiFetch("/ops/outbox/replay", { method: "POST" });
      toast(`DLQ Replayed: ${res.delivered} delivered`);
      await loadOps();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById("btnCreateBackup").addEventListener("click", async () => {
    try {
      const res = await apiFetch("/ops/backup", { method: "POST" });
      toast(`Verified backup created: ${res.backup_file}`);
      await loadOps();
    } catch (err) { toast(err.message, true); }
  });
}

(async function init() {
  setupRoleSwitcher();
  setupTabs();
  bindEvents();
  await loginAs("founder@wowgoa.in");
})();
