import { $, apiJson, copyText, initTheme, toast } from "./dom.js";
import {
  createLogConsole,
  openDetailDialog,
  openRedeemDialog,
  renderAccountsTable,
  renderDomainsDialog,
  renderJobHeader,
  renderMailStatus,
  renderProxy,
} from "./views.js";

const state = {
  accounts: [],
  accountByEmail: new Map(),
  job: null,
  workerMail: null,
  mailUrl: "http://127.0.0.1:8787",
  redeemTargetEmail: "",
  detailAccount: null,
};

const consoleView = createLogConsole($("log-box"), $("log-count"));
let searchTimer = 0;

function setAccounts(accounts) {
  state.accounts = accounts || [];
  state.accountByEmail = new Map(state.accounts.map((row) => [row.email, row]));
  renderAccounts();
}

function renderAccounts() {
  renderAccountsTable({
    accounts: state.accounts,
    query: $("search-input").value,
    filter: $("filter-select").value,
    mailUrl: state.mailUrl,
  });
}

function updateJob(job, { syncLogs = true } = {}) {
  state.job = job;
  renderJobHeader(job);
  if (syncLogs && job?.logs) consoleView.sync(job.logs, job.id);
}

function syncCountPresets() {
  const val = $("input-count").value.trim();
  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.count === val);
  });
}

async function handleActivateOwnInvite(row, button) {
  button.disabled = true;
  try {
    const { res, body } = await apiJson("/api/muse/accounts/activate-invite", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: row.email, proxy: $("input-proxy").value.trim() }),
    });
    if (res.ok && body.ok) {
      toast(`Đã kích hoạt mã mời riêng: ${body.result.ownInvite.code}`);
    } else {
      toast(`Không thể tạo mã riêng: ${body.result?.error || body.error || res.status}`);
    }
  } finally {
    button.disabled = false;
  }
}

async function refreshStatus(forceRefresh = false) {
  const { body } = await apiJson(forceRefresh ? "/api/muse/status?refresh=1" : "/api/muse/status");
  if (!body?.ok) return;
  state.workerMail = body.workerMail || null;
  state.mailUrl = body.workerMail?.url || state.mailUrl;
  $("mail-open-link").href = state.mailUrl;

  renderMailStatus(state.workerMail);
  if (body.proxy?.info) renderProxy(body.proxy.info);
  updateJob(body.job);
  if ($("domains-dialog").open) renderDomainsDialog(state.workerMail);
}

async function checkProxy() {
  const btn = $("check-proxy-btn");
  btn.disabled = true;
  $("proxy-status-text").textContent = "Đang kiểm tra…";
  try {
    const { body } = await apiJson("/api/muse/check-proxy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proxy: $("input-proxy").value.trim() }),
    });
    renderProxy(body.info || { proxy: body.proxy });
  } finally {
    btn.disabled = false;
  }
}

function onSse(source, eventName, handler) {
  source.addEventListener(eventName, (event) => {
    try {
      handler(JSON.parse(event.data));
    } catch {}
  });
}

function connectEvents() {
  const source = new EventSource("/api/muse/events");

  onSse(source, "snapshot", (data) => {
    if (data.proxy) renderProxy(data.proxy);
    updateJob(data.job);
    setAccounts(data.accounts);
  });
  onSse(source, "job_started", (job) => updateJob(job));
  onSse(source, "job_progress", (job) => updateJob(job, { syncLogs: false }));
  onSse(source, "step", (payload) => {
    if (!state.job) return;
    state.job.currentIndex = payload.currentIndex;
    state.job.currentEmail = payload.currentEmail;
    state.job.steps = payload.steps;
    renderJobHeader(state.job);
  });
  onSse(source, "log", (entry) => {
    if (!state.job) return;
    if (!Array.isArray(state.job.logs)) state.job.logs = [];
    state.job.logs.push(entry);
    if (state.job.logs.length > 200) state.job.logs.shift();
    consoleView.append(entry, state.job.logs.length);
  });
  onSse(source, "account_done", (data) => {
    updateJob(data.job, { syncLogs: false });
    setAccounts(data.accounts);
  });
  onSse(source, "account_fail", (data) => updateJob(data.job, { syncLogs: false }));
  onSse(source, "job_done", (data) => {
    updateJob(data.job);
    setAccounts(data.accounts);
  });
  onSse(source, "accounts_updated", (data) => setAccounts(data.accounts));
  onSse(source, "proxy", (proxy) => renderProxy(proxy));
}

function bindEvents() {
  $("run-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const startBtn = $("start-btn");
    startBtn.disabled = true;
    const payload = {
      count: Number($("input-count").value || 1),
      concurrency: Number($("input-concurrency").value || 1),
      region: $("input-region").value,
      inviteCode: $("input-invite").value.trim(),
      proxy: $("input-proxy").value.trim(),
      activateOwnInvite: $("input-own-invite").checked,
      saveCookies: $("input-save-cookies").checked,
    };
    const { res, body } = await apiJson("/api/muse/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      startBtn.disabled = Boolean(state.job?.running);
      toast(body.error || "Không thể khởi chạy.");
    }
  });

  $("stop-btn").addEventListener("click", async () => {
    await apiJson("/api/muse/stop", { method: "POST" });
  });

  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("input-count").value = btn.dataset.count;
      syncCountPresets();
    });
  });
  $("input-count").addEventListener("input", syncCountPresets);

  $("region-segmented").addEventListener("click", (event) => {
    const btn = event.target.closest(".seg-btn");
    if (!btn) return;
    $("input-region").value = btn.dataset.region;
    $("region-segmented").querySelectorAll(".seg-btn").forEach((b) => {
      const active = b === btn;
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-checked", String(active));
    });
  });

  $("filter-tabs").addEventListener("click", (event) => {
    const tab = event.target.closest(".filter-tab");
    if (!tab) return;
    $("filter-select").value = tab.dataset.filter;
    $("filter-tabs").querySelectorAll(".filter-tab").forEach((t) => {
      const active = t === tab;
      t.classList.toggle("is-active", active);
      t.setAttribute("aria-selected", String(active));
    });
    renderAccounts();
  });

  $("toggle-wrap-btn").addEventListener("click", () => {
    const wrapped = $("log-box").classList.toggle("is-wrapped");
    $("toggle-wrap-btn").classList.toggle("is-active", wrapped);
    $("toggle-wrap-btn").setAttribute("aria-pressed", String(wrapped));
  });

  $("clear-logs-btn").addEventListener("click", () => {
    consoleView.clear(state.job?.logs?.length || 0);
  });

  // Single delegated click listener for all account rows
  $("accounts-tbody").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === "copy") {
      copyText(btn.dataset.copyValue || "", btn.dataset.copyLabel || "dữ liệu", btn);
      return;
    }
    const row = state.accountByEmail.get(btn.dataset.email || "");
    if (!row) return;
    if (action === "redeem") {
      state.redeemTargetEmail = row.email;
      openRedeemDialog(row, $("input-invite").value.trim(), $("input-proxy").value.trim());
    } else if (action === "activate") {
      handleActivateOwnInvite(row, btn);
    } else if (action === "detail") {
      state.detailAccount = row;
      openDetailDialog(row);
    }
  });

  $("redeem-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const code = $("redeem-code-input").value.trim();
    if (!code || !state.redeemTargetEmail) return;
    const submitBtn = $("redeem-submit-btn");
    const errEl = $("redeem-error");
    submitBtn.disabled = true;
    errEl.hidden = true;
    try {
      const { res, body } = await apiJson("/api/muse/accounts/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: state.redeemTargetEmail,
          inviteCode: code,
          proxy: $("input-proxy").value.trim(),
        }),
      });
      if (res.ok && body.ok) {
        $("redeem-dialog").close();
        toast(`Đã nhập mã ${code} thành công cho ${state.redeemTargetEmail}`);
      } else {
        errEl.textContent = body.result?.body?.detail || body.error || `Thất bại (${res.status})`;
        errEl.hidden = false;
      }
    } finally {
      submitBtn.disabled = false;
    }
  });

  $("dead-domains-btn").addEventListener("click", () => {
    renderDomainsDialog(state.workerMail);
    $("domains-dialog").showModal();
  });

  $("domains-refresh-btn").addEventListener("click", async () => {
    const btn = $("domains-refresh-btn");
    btn.disabled = true;
    try {
      await refreshStatus(true);
      toast("Đã kiểm tra lại DNS MX các domain.");
    } finally {
      btn.disabled = false;
    }
  });

  $("detail-copy-json-btn").addEventListener("click", () => {
    if (state.detailAccount) copyText(JSON.stringify(state.detailAccount, null, 2), "JSON");
  });

  $("detail-copy-link-btn").addEventListener("click", () => {
    const link = state.detailAccount?.ownInvite?.inviteLink;
    if (link) copyText(link, "link mời riêng");
  });

  document.querySelectorAll("[data-close-dialog]").forEach((btn) => {
    btn.addEventListener("click", () => $(btn.dataset.closeDialog)?.close());
  });

  document.querySelectorAll("dialog").forEach((dlg) => {
    dlg.addEventListener("click", (event) => {
      if (event.target === dlg) dlg.close();
    });
  });

  $("check-proxy-btn").addEventListener("click", checkProxy);
  $("search-input").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderAccounts, 80);
  });
}

initTheme();
syncCountPresets();
bindEvents();
await refreshStatus();
connectEvents();
