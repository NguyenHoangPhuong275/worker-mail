import { $, apiJson, copyText, initTheme, toast } from "./dom.js";
import { createPillGlider, initAmbientCanvas, initButtonRipples, initSpotlightCards } from "./effects.js";
import {
  MAX_LOG_LINES,
  createLogConsole,
  filterAccounts,
  openDetailDialog,
  openRedeemDialog,
  renderAccountsTable,
  renderDomainsDialog,
  renderJobHeader,
  renderMailStatus,
  renderProxy,
  renderSseStatus,
} from "./views.js";

const PREFS_KEY = "muse-ui-prefs";

const state = {
  accounts: [],
  accountByEmail: new Map(),
  job: null,
  workerMail: null,
  mailUrl: "http://127.0.0.1:8787",
  redeemTargetEmail: "",
  detailAccount: null,
  freshEmail: "",
  lastProxyInfo: null,
  serverDefaultProxy: "",
  page: 1,
  pageSize: 10,
};

const consoleView = createLogConsole($("log-box"), $("log-count"), $("scroll-tail-btn"));
const ambientFx = initAmbientCanvas($("fx-canvas"));
const regionGlider = createPillGlider($("region-segmented"), ".seg-btn");
const filterGlider = createPillGlider($("filter-tabs"), ".filter-tab");

let searchTimer = 0;
let elapsedTimer = 0;

function readPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) || "null");
  } catch {
    return null;
  }
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      count: Number($("input-count").value || 1),
      concurrency: Number($("input-concurrency").value || 1),
      region: $("input-region").value || "JP",
      inviteCode: $("input-invite").value.trim().toUpperCase(),
      proxy: $("input-proxy").value.trim(),
      baseDefaultProxy: state.serverDefaultProxy || "",
      activateOwnInvite: $("input-own-invite").checked,
      saveCookies: $("input-save-cookies").checked,
      consoleWrap: $("log-box").classList.contains("is-wrapped"),
      pageSize: state.pageSize,
    }));
  } catch {}
}

function setRegion(region, persist = true) {
  const normalized = region === "US" ? "US" : "JP";
  $("input-region").value = normalized;
  $("region-segmented").querySelectorAll(".seg-btn").forEach((b) => {
    const active = b.dataset.region === normalized;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-checked", String(active));
  });
  regionGlider.sync();
  if (persist) savePrefs();
}

function setFilter(filter) {
  $("filter-select").value = filter;
  $("filter-tabs").querySelectorAll(".filter-tab").forEach((t) => {
    const active = t.dataset.filter === filter;
    t.classList.toggle("is-active", active);
    t.setAttribute("aria-selected", String(active));
  });
  state.page = 1;
  filterGlider.sync();
  renderAccounts();
}

function setConsoleWrap(wrapped, persist = true) {
  $("log-box").classList.toggle("is-wrapped", wrapped);
  $("toggle-wrap-btn").classList.toggle("is-active", wrapped);
  $("toggle-wrap-btn").setAttribute("aria-pressed", String(wrapped));
  if (persist) savePrefs();
}

function restorePrefs() {
  const prefs = readPrefs();
  if (!prefs) return;
  if (Number.isInteger(prefs.count) && prefs.count >= 1 && prefs.count <= 50) {
    $("input-count").value = String(prefs.count);
  }
  if (Number.isInteger(prefs.concurrency) && prefs.concurrency >= 1 && prefs.concurrency <= 5) {
    $("input-concurrency").value = String(prefs.concurrency);
  }
  if (prefs.region === "JP" || prefs.region === "US") setRegion(prefs.region, false);
  if (typeof prefs.inviteCode === "string") $("input-invite").value = prefs.inviteCode;
  if (typeof prefs.proxy === "string") $("input-proxy").value = prefs.proxy;
  if (typeof prefs.activateOwnInvite === "boolean") $("input-own-invite").checked = prefs.activateOwnInvite;
  if (typeof prefs.saveCookies === "boolean") $("input-save-cookies").checked = prefs.saveCookies;
  if (typeof prefs.consoleWrap === "boolean") setConsoleWrap(prefs.consoleWrap, false);
  if ([10, 20, 50].includes(prefs.pageSize)) {
    state.pageSize = prefs.pageSize;
    if ($("page-size-select")) $("page-size-select").value = String(prefs.pageSize);
  }
}

function syncSearchControls() {
  const hasText = $("search-input").value.length > 0;
  $("search-clear-btn").hidden = !hasText;
  $("search-kbd").hidden = hasText;
}

function formatElapsed(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function syncElapsedClock(job) {
  clearInterval(elapsedTimer);
  const chip = $("job-elapsed");
  const text = $("job-elapsed-text");
  if (!chip || !text) return;

  if (!job?.startedAt) {
    chip.hidden = true;
    return;
  }

  const startMs = Date.parse(job.startedAt);
  if (!Number.isFinite(startMs)) {
    chip.hidden = true;
    return;
  }

  chip.hidden = false;
  if (job.running) {
    const update = () => { text.textContent = formatElapsed(Date.now() - startMs); };
    update();
    elapsedTimer = setInterval(update, 1000);
  } else if (job.finishedAt) {
    const endMs = Date.parse(job.finishedAt);
    text.textContent = formatElapsed((Number.isFinite(endMs) ? endMs : Date.now()) - startMs);
  }
}

function setAccounts(accounts, freshEmail = "") {
  state.accounts = accounts || [];
  state.accountByEmail = new Map(state.accounts.map((row) => [row.email, row]));
  state.freshEmail = freshEmail;
  renderAccounts();
  state.freshEmail = "";
  requestAnimationFrame(() => filterGlider.sync());
}

function renderAccounts() {
  const result = renderAccountsTable({
    accounts: state.accounts,
    query: $("search-input").value,
    filter: $("filter-select").value,
    mailUrl: state.mailUrl,
    freshEmail: state.freshEmail,
    page: state.page,
    pageSize: state.pageSize,
  });
  if (result?.page) state.page = result.page;
}

function updateJob(job, { syncLogs = true } = {}) {
  state.job = job;
  renderJobHeader(job);
  syncElapsedClock(job);
  if (syncLogs && job?.logs) consoleView.sync(job.logs, job.id);
}

function syncCountPresets() {
  const val = $("input-count").value.trim();
  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.count === val);
  });
}

function openDomainsModal() {
  renderDomainsDialog(state.workerMail);
  $("domains-dialog").showModal();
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
      toast(`Đã kích hoạt mã mời riêng: ${body.result.ownInvite.code}`, "ok");
    } else {
      toast(`Không thể tạo mã riêng: ${body.result?.error || body.error || res.status}`, "err");
    }
  } finally {
    button.disabled = false;
  }
}

async function refreshStatus(forceRefresh = false) {
  const { body } = await apiJson(forceRefresh ? "/api/muse/status?refresh=1" : "/api/muse/status");
  if (!body?.ok) return null;
  state.workerMail = body.workerMail || null;
  state.mailUrl = body.workerMail?.url || state.mailUrl;
  $("mail-open-link").href = state.mailUrl;

  const configured = String(body.proxy?.configured || "").trim();
  if (configured) {
    const prefs = readPrefs();
    const currentInput = $("input-proxy").value.trim();
    const serverDefaultChanged = prefs?.baseDefaultProxy !== configured;
    const isInheritedDefault = prefs?.proxy === undefined
      || currentInput === "http://127.0.0.1:60000"
      || (prefs?.baseDefaultProxy && currentInput === prefs.baseDefaultProxy);
    state.serverDefaultProxy = configured;
    if (serverDefaultChanged && isInheritedDefault) {
      $("input-proxy").value = configured;
      savePrefs();
    }
  }

  renderMailStatus(state.workerMail);
  if (!state.lastProxyInfo && body.proxy?.info) {
    state.lastProxyInfo = body.proxy.info;
  }
  renderProxy(state.lastProxyInfo, $("input-proxy").value.trim());
  if (!state.job && body.job) updateJob(body.job);
  if ($("domains-dialog").open) renderDomainsDialog(state.workerMail);
  return body;
}

async function checkProxy() {
  const proxy = $("input-proxy").value.trim();
  if (!proxy) {
    state.lastProxyInfo = null;
    renderProxy(null, "");
    return;
  }
  const btn = $("check-proxy-btn");
  btn.disabled = true;
  btn.classList.add("is-spinning");
  $("proxy-status-text").textContent = "Đang kiểm tra…";
  try {
    const { res, body } = await apiJson("/api/muse/check-proxy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proxy }),
    });
    if (!res.ok) {
      state.lastProxyInfo = { ok: false, error: body.error || `Lỗi (${res.status})`, proxy };
      renderProxy(state.lastProxyInfo, proxy);
      toast(body.error || "Proxy không hợp lệ.", "err");
      return;
    }
    state.lastProxyInfo = body.info || { proxy: body.proxy };
    renderProxy(state.lastProxyInfo, proxy);
  } finally {
    btn.disabled = false;
    btn.classList.remove("is-spinning");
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
  source.addEventListener("open", () => renderSseStatus(true));
  source.addEventListener("error", () => renderSseStatus(false));

  onSse(source, "snapshot", (data) => {
    renderSseStatus(true);
    if (data.proxy) {
      state.lastProxyInfo = data.proxy;
      renderProxy(data.proxy, $("input-proxy").value.trim());
    }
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
    if (state.job.logs.length > MAX_LOG_LINES) state.job.logs.shift();
    consoleView.append(entry, state.job.logs.length);
  });
  onSse(source, "account_done", (data) => {
    updateJob(data.job, { syncLogs: false });
    setAccounts(data.accounts, data.record?.email || "");
    const rect = $("pipeline-panel")?.getBoundingClientRect();
    if (rect) ambientFx.burst(rect.left + rect.width * 0.55, rect.top + 42);
    toast(`Hoàn tất ${data.record?.email || "tài khoản mới"}`, "ok");
  });
  onSse(source, "account_fail", (data) => updateJob(data.job, { syncLogs: false }));
  onSse(source, "job_done", (data) => {
    updateJob(data.job);
    setAccounts(data.accounts);
  });
  onSse(source, "accounts_updated", (data) => setAccounts(data.accounts));
  onSse(source, "proxy", (proxy) => {
    state.lastProxyInfo = proxy;
    renderProxy(proxy, $("input-proxy").value.trim());
  });
}

function bindEvents() {
  $("run-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const startBtn = $("start-btn");
    startBtn.disabled = true;
    const inviteCode = $("input-invite").value.trim().toUpperCase();
    $("input-invite").value = inviteCode;
    savePrefs();

    const payload = {
      count: Number($("input-count").value || 1),
      concurrency: Number($("input-concurrency").value || 1),
      region: $("input-region").value,
      inviteCode,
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
      toast(body.error || "Không thể khởi chạy.", "err");
    }
  });

  $("stop-btn").addEventListener("click", async () => {
    await apiJson("/api/muse/stop", { method: "POST" });
  });

  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("input-count").value = btn.dataset.count;
      syncCountPresets();
      savePrefs();
    });
  });

  $("input-count").addEventListener("input", () => {
    syncCountPresets();
    savePrefs();
  });
  $("input-concurrency").addEventListener("input", savePrefs);
  $("input-own-invite").addEventListener("change", savePrefs);
  $("input-save-cookies").addEventListener("change", savePrefs);
  $("input-invite").addEventListener("blur", () => {
    $("input-invite").value = $("input-invite").value.trim().toUpperCase();
    savePrefs();
  });
  $("input-proxy").addEventListener("change", () => {
    const proxy = $("input-proxy").value.trim();
    $("input-proxy").value = proxy;
    state.lastProxyInfo = null;
    savePrefs();
    renderProxy(null, proxy);
  });

  $("region-segmented").addEventListener("click", (event) => {
    const btn = event.target.closest(".seg-btn");
    if (btn) setRegion(btn.dataset.region, true);
  });

  $("filter-tabs").addEventListener("click", (event) => {
    const tab = event.target.closest(".filter-tab");
    if (tab) setFilter(tab.dataset.filter);
  });

  $("copy-all-invites-btn").addEventListener("click", () => {
    const visible = filterAccounts(state.accounts, $("search-input").value, $("filter-select").value);
    const codes = visible.map((r) => r.ownInvite?.code).filter(Boolean);
    if (!codes.length) return toast("Không có mã mời riêng nào trong bộ lọc hiện tại.");
    copyText(codes.join("\n"), `${codes.length} mã mời riêng`);
  });

  $("copy-logs-btn").addEventListener("click", () => {
    const text = consoleView.getVisibleText();
    if (!text) return toast("Console chưa có nhật ký để sao chép.");
    copyText(text, "console log");
  });

  $("toggle-wrap-btn").addEventListener("click", () => {
    setConsoleWrap(!$("log-box").classList.contains("is-wrapped"), true);
  });

  $("clear-logs-btn").addEventListener("click", () => {
    consoleView.clear(state.job?.logs?.length || 0);
  });

  // Single delegated click listener for all account rows (buttons + copyable badges)
  $("accounts-tbody").addEventListener("click", (event) => {
    const target = event.target.closest("[data-action]");
    if (!target) return;
    const action = target.dataset.action;
    if (action === "copy") {
      const btn = target.classList.contains("btn-icon") ? target : null;
      copyText(target.dataset.copyValue || "", target.dataset.copyLabel || "dữ liệu", btn);
      return;
    }
    const row = state.accountByEmail.get(target.dataset.email || "");
    if (!row) return;
    if (action === "redeem") {
      state.redeemTargetEmail = row.email;
      openRedeemDialog(row, $("input-invite").value.trim(), $("input-proxy").value.trim());
    } else if (action === "activate") {
      handleActivateOwnInvite(row, target);
    } else if (action === "detail") {
      state.detailAccount = row;
      openDetailDialog(row);
    }
  });

  $("redeem-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const code = $("redeem-code-input").value.trim().toUpperCase();
    $("redeem-code-input").value = code;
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
        toast(`Đã nhập mã ${code} thành công cho ${state.redeemTargetEmail}`, "ok");
      } else {
        errEl.textContent = body.result?.body?.detail || body.error || `Thất bại (${res.status})`;
        errEl.hidden = false;
      }
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Entire mail pill opens DNS MX inspector (except when clicking external inbox link)
  $("mail-pill").addEventListener("click", (event) => {
    if (event.target.closest("a")) return;
    openDomainsModal();
  });
  $("mail-pill").addEventListener("keydown", (event) => {
    if ((event.key === "Enter" || event.key === " ") && event.target === $("mail-pill")) {
      event.preventDefault();
      openDomainsModal();
    }
  });

  $("domains-refresh-btn").addEventListener("click", async () => {
    const btn = $("domains-refresh-btn");
    btn.disabled = true;
    try {
      await refreshStatus(true);
      toast("Đã kiểm tra lại DNS MX các domain.", "ok");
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
    syncSearchControls();
    state.page = 1;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderAccounts, 80);
  });
  $("search-input").addEventListener("keydown", (event) => {
    if (event.key === "Escape" && $("search-input").value) {
      clearTimeout(searchTimer);
      $("search-input").value = "";
      state.page = 1;
      syncSearchControls();
      renderAccounts();
    }
  });
  $("search-clear-btn").addEventListener("click", () => {
    clearTimeout(searchTimer);
    $("search-input").value = "";
    state.page = 1;
    syncSearchControls();
    renderAccounts();
    $("search-input").focus();
  });
  $("reset-filter-btn").addEventListener("click", () => {
    clearTimeout(searchTimer);
    $("search-input").value = "";
    syncSearchControls();
    setFilter("all");
  });

  $("page-size-select")?.addEventListener("change", () => {
    const val = Number($("page-size-select").value) || 10;
    state.pageSize = val;
    state.page = 1;
    savePrefs();
    renderAccounts();
  });

  $("pagination")?.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-page]");
    if (!btn || btn.disabled) return;
    const nextPage = Number(btn.dataset.page);
    if (!Number.isInteger(nextPage) || nextPage === state.page) return;
    state.page = nextPage;
    renderAccounts();
    document.querySelector(".table-wrap")?.scrollTo({ top: 0, behavior: "smooth" });
  });

  // Global keyboard ergonomics: "/" focuses search, Ctrl+Enter runs batch
  document.addEventListener("keydown", (event) => {
    const openDialog = document.querySelector("dialog[open]");
    if (openDialog) return;

    const tag = document.activeElement?.tagName;
    const isTyping = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable;

    if (event.key === "/" && !isTyping && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      $("search-input").focus();
      $("search-input").select();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !state.job?.running) {
      event.preventDefault();
      $("run-form").requestSubmit();
    }
  });
}

initTheme();
restorePrefs();
renderProxy(null, $("input-proxy").value.trim());
initSpotlightCards();
initButtonRipples();
syncCountPresets();
syncSearchControls();
bindEvents();

// Connect SSE immediately so accounts, KPIs, and console hydrate in <10ms without waiting on DNS MX checks
connectEvents();
refreshStatus().then((initialStatus) => {
  if (!initialStatus?.proxy?.info && !state.lastProxyInfo && $("input-proxy").value.trim()) {
    checkProxy();
  }
});
