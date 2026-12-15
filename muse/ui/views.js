import { $, createCopyButton, el, icon } from "./dom.js";
import { animateNumber } from "./effects.js";

export const MAX_LOG_LINES = 50;
const EMPTY_LOG_TEXT = "Sẵn sàng ghi nhận tiến trình xử lý theo thời gian thực…";
const BASE_TITLE = "Buff Token Muse & VM";

const LOG_TAG_LABELS = Object.freeze({
  SYS: "Hệ thống",
  MAIL: "Hộp thư",
  AUTH: "Kết nối",
  OTP: "Xác thực",
  REG: "Tài khoản",
  TOS: "Điều khoản",
  VM: "Không gian",
  BUFF: "Nhập mã",
  CODE: "Mã riêng",
  DONE: "Hoàn tất",
  FAIL: "Sự cố",
  STOP: "Tạm dừng",
});

let lastTableKey = "";
let lastAccountsRef = null;

export function maskProxyDisplay(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  const fourPart = value.match(/^([^:/@\s]+):(\d{1,5}):[^:\s]+:.+$/);
  if (fourPart) return `http://${fourPart[1]}:${fourPart[2]}`;
  return value.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/@\s]+@/i, "$1");
}

function makeBadge(className, label, withDot = false) {
  const span = el("span", `badge ${className}`);
  if (withDot) span.append(el("i", "badge-dot-sm"));
  span.append(label);
  return span;
}

const LOG_TOKEN_RE = /(?<email>[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})|(?<url>https?:\/\/[^\s·)]+)|(?<codePrefix>mã\s+(?:xác nhận|giới thiệu riêng|giới thiệu|mời riêng|buff|riêng)\s+)(?<code>[A-Z0-9]{5,12})|(?<idPrefix>(?:mã\s+tài\s+khoản|không\s+gian\s+làm\s+việc|IP|Mạng)\s+)(?<id>\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?|\d{8,24}|[a-f0-9]{6,12}…?)/gi;

function appendHighlightedText(container, text) {
  let cursor = 0;
  LOG_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = LOG_TOKEN_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      container.append(document.createTextNode(text.slice(cursor, match.index)));
    }
    const g = match.groups || {};
    if (g.email) {
      container.append(el("span", "tok-email", g.email));
    } else if (g.url) {
      container.append(el("span", "tok-url", g.url));
    } else if (g.code) {
      container.append(document.createTextNode(g.codePrefix || ""), el("span", "tok-code", g.code));
    } else if (g.id) {
      container.append(document.createTextNode(g.idPrefix || ""), el("span", "tok-id", g.id));
    } else {
      container.append(document.createTextNode(match[0]));
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    container.append(document.createTextNode(text.slice(cursor)));
  }
}

function buildLogLine(entry, animate = false) {
  const time = entry.ts ? new Date(entry.ts).toLocaleTimeString("vi-VN") : "--:--:--";
  if (entry.level === "divider") {
    const div = el("div", `log-line is-divider${animate ? " is-enter" : ""}`);
    div.append(el("span", "log-divider-pill", entry.text || ""));
    div.dataset.copyLine = `── ${entry.text || ""} ──`;
    return div;
  }

  let tag = entry.tag || "";
  let text = String(entry.text || "");
  if (!tag) {
    const match = text.match(/^\[([A-Z]{2,6})\]\s*(.*)$/);
    if (match) {
      tag = match[1];
      text = match[2];
    } else {
      tag = entry.level === "error" ? "FAIL" : entry.level === "success" ? "DONE" : "SYS";
    }
  }
  const tagKey = tag.toLowerCase();
  const tagLabel = LOG_TAG_LABELS[tag] || tag;
  const row = el("div", `log-line is-${entry.level || "info"}${animate ? " is-enter" : ""}`);
  const badge = el("span", `log-tag tag-${tagKey}`);
  badge.append(el("i", "log-tag-dot"), tagLabel);
  row.append(
    el("span", "log-ts", time),
    badge,
  );
  if (entry.worker) row.append(el("span", "log-worker", `Luồng ${entry.worker}`));
  const msgEl = el("span", "log-msg");
  appendHighlightedText(msgEl, text);
  row.append(msgEl);
  row.dataset.copyLine = `${time} | ${tagLabel}${entry.worker ? ` | Luồng ${entry.worker}` : ""} | ${text}`;
  return row;
}

/** Incremental O(1) console renderer with smart auto-scroll and scroll-to-tail pill. */
export function createLogConsole(box, countEl, tailBtn) {
  let hiddenCount = 0;
  let lastJobId = null;
  let visibleCount = 0;
  let renderedSignature = "";

  function isNearBottom() {
    return box.scrollHeight - box.scrollTop - box.clientHeight < 48;
  }

  function syncTailBtn() {
    if (!tailBtn) return;
    tailBtn.hidden = visibleCount === 0 || isNearBottom();
  }

  function scrollToBottom(smooth = false) {
    if (smooth && typeof box.scrollTo === "function") {
      box.scrollTo({ top: box.scrollHeight, behavior: "smooth" });
    } else {
      box.scrollTop = box.scrollHeight;
    }
    if (tailBtn) tailBtn.hidden = true;
  }

  box.addEventListener("scroll", syncTailBtn, { passive: true });
  tailBtn?.addEventListener("click", () => scrollToBottom(true));

  function updateCount(n) {
    visibleCount = n;
    countEl.textContent = `${n} mục`;
  }

  function stickToBottom(shouldStick) {
    if (shouldStick || box.scrollTop === 0) scrollToBottom(false);
    else syncTailBtn();
  }

  function showEmpty() {
    const empty = el("div", "log-empty");
    empty.append(el("span", "log-cursor"), el("span", "", EMPTY_LOG_TEXT));
    box.replaceChildren(empty);
    updateCount(0);
    syncTailBtn();
  }

  function renderFull(logs) {
    const visible = logs.slice(hiddenCount);
    const shouldStick = isNearBottom();
    if (!visible.length) {
      showEmpty();
      return;
    }
    const frag = document.createDocumentFragment();
    for (const entry of visible) frag.append(buildLogLine(entry, false));
    box.replaceChildren(frag);
    updateCount(visible.length);
    stickToBottom(shouldStick);
  }

  function sync(logs, jobId) {
    const list = logs || [];
    if (jobId && jobId !== lastJobId) {
      lastJobId = jobId;
      hiddenCount = 0;
      renderedSignature = "";
    }
    const last = list[list.length - 1];
    const sig = `${jobId || ""}|${list.length}|${hiddenCount}|${last?.ts || ""}|${last?.text || ""}`;
    if (sig === renderedSignature) return;
    renderedSignature = sig;
    renderFull(list);
  }

  function append(entry, totalLogsAfterPush) {
    if (hiddenCount > 0 && totalLogsAfterPush >= MAX_LOG_LINES) {
      hiddenCount = Math.max(0, hiddenCount - 1);
    }
    const shouldStick = isNearBottom();
    if (visibleCount === 0) box.replaceChildren();
    box.append(buildLogLine(entry, true));

    const maxVisible = MAX_LOG_LINES - hiddenCount;
    while (box.childElementCount > maxVisible && box.firstElementChild) {
      box.firstElementChild.remove();
    }
    updateCount(box.childElementCount);
    renderedSignature = `${lastJobId || ""}|${totalLogsAfterPush}|${hiddenCount}|${entry?.ts || ""}|${entry?.text || ""}`;
    stickToBottom(shouldStick);
  }

  function clear(currentLogLength) {
    hiddenCount = currentLogLength || 0;
    renderedSignature = "";
    showEmpty();
  }

  function getVisibleText() {
    if (visibleCount === 0) return "";
    return Array.from(box.querySelectorAll(".log-line"))
      .map((row) => row.dataset.copyLine || row.textContent?.trim() || "")
      .filter(Boolean)
      .join("\n");
  }

  return { sync, append, clear, getVisibleText, scrollToBottom };
}

export function renderSummary(accounts) {
  const total = accounts.length;
  let activated = 0;
  let redeemed = 0;
  let ownCount = 0;
  let usedTotal = 0;
  let maxTotal = 0;

  for (const acc of accounts) {
    if (acc.activationStatus?.status?.hasCompletedActivation || acc.vm?.id) activated += 1;
    if (acc.hasRedeemedInviteCode || acc.redeemResult?.status === 200) redeemed += 1;
    if (acc.ownInvite?.code) {
      ownCount += 1;
      usedTotal += Number(acc.ownInvite.useCount) || 0;
      maxTotal += Number(acc.ownInvite.maxUses) || 30;
    }
  }

  const unredeemed = total - redeemed;
  const activatedPct = total ? Math.round((activated / total) * 100) : 0;
  const redeemedPct = total ? Math.round((redeemed / total) * 100) : 0;
  const ownPct = total ? Math.round((ownCount / total) * 100) : 0;

  animateNumber($("stat-total"), total);
  $("stat-total-meta").textContent = total ? "Lưu trong accounts.jsonl" : "Chưa có dữ liệu";
  animateNumber($("stat-activated"), activated);
  animateNumber($("stat-activated-pct"), activatedPct, (v) => `${Math.round(v)}%`);
  animateNumber($("stat-redeemed"), redeemed);
  $("stat-redeemed-meta").textContent = `${redeemed}/${total} đã nhập`;
  animateNumber($("stat-own-invite"), ownCount);
  $("stat-own-uses").textContent = `${usedTotal}/${maxTotal} lượt`;

  $("meter-total").style.width = total ? "100%" : "0%";
  $("meter-activated").style.width = `${activatedPct}%`;
  $("meter-redeemed").style.width = `${redeemedPct}%`;
  $("meter-own").style.width = `${ownPct}%`;

  // Update per-tab filter counters in the same pass
  const tabCounts = { all: total, activated, redeemed, unredeemed };
  for (const [key, count] of Object.entries(tabCounts)) {
    const node = $(`tab-count-${key}`);
    if (node) node.textContent = String(count);
  }
}

export function renderProxy(info, configuredProxy = "") {
  const pill = $("proxy-pill");
  const text = $("proxy-status-text");
  const safeConfigured = maskProxyDisplay(configuredProxy);
  if (!info) {
    if (!safeConfigured) {
      pill.className = "status-pill is-warn";
      text.textContent = "Trực tiếp · không proxy";
      text.title = "Đang để trống HTTP Proxy (chạy kết nối trực tiếp)";
      return;
    }
    pill.className = "status-pill";
    text.textContent = "Proxy chưa kiểm tra";
    text.title = safeConfigured;
    return;
  }
  if (info.query) {
    const flaggedProxy = info.isProxy === true || info.proxy === true;
    if (info.hosting || flaggedProxy) {
      const flagLabel = info.hosting && flaggedProxy ? "DC/Proxy" : info.hosting ? "DC" : "Proxy";
      pill.className = "status-pill is-warn";
      text.textContent = `${info.query} · ${info.countryCode} (${flagLabel})`;
      text.title = `IP bị đánh dấu ${flagLabel}: ${info.query} (${info.countryCode} · ${info.isp}), dễ bị yêu cầu xác minh bảo mật`;
    } else {
      pill.className = "status-pill is-ok";
      text.textContent = `${info.query} · ${info.countryCode}`;
      text.title = `IP mạng: ${info.query} (${info.countryCode} · ${info.isp})`;
    }
  } else {
    pill.className = "status-pill is-err";
    text.textContent = info.error ? "Proxy không hợp lệ" : "Proxy không phản hồi";
    text.title = info.error || `Proxy ${maskProxyDisplay(info.proxy) || safeConfigured} không phản hồi`;
  }
}

export function renderMailStatus(workerMail) {
  const mailPill = $("mail-pill");
  const statusText = $("mail-status-text");
  const deadBtn = $("dead-domains-btn");

  if (workerMail?.ok) {
    const dead = workerMail.deadDomains || [];
    mailPill.className = dead.length ? "status-pill is-warn is-clickable" : "status-pill is-ok is-clickable";
    statusText.textContent = dead.length
      ? `Hộp thư: ${workerMail.domainCount}/${workerMail.totalDomains}`
      : `Hộp thư: ${workerMail.domainCount} miền`;
    statusText.title = dead.length
      ? `Đã lọc ${dead.length} tên miền lỗi: ${dead.map((d) => `${d.domain} (${d.reason})`).join(", ")}`
      : `${workerMail.domainCount} tên miền hoạt động bình thường, nhấn để xem chi tiết`;
    deadBtn.hidden = dead.length === 0;
    if (dead.length) deadBtn.textContent = `${dead.length} lỗi`;
  } else {
    mailPill.className = "status-pill is-err is-clickable";
    statusText.textContent = "Hộp thư: Mất kết nối";
    statusText.title = "";
    deadBtn.hidden = true;
  }
}

export function renderSseStatus(connected) {
  const pill = $("sse-pill");
  const text = $("sse-status-text");
  if (!pill || !text) return;
  pill.classList.toggle("is-reconnecting", !connected);
  text.textContent = connected ? "Trực tuyến" : "Đang kết nối lại…";
}

function computeProgressPercent(job) {
  if (!job) return 0;
  if (!job.running && job.finishedAt && job.total > 0) return 100;
  if (!job.running) return 0;

  if (job.total === 1 && Array.isArray(job.steps) && job.steps.length) {
    let finished = 0;
    let hasRunning = false;
    for (const s of job.steps) {
      if (s.state === "running") hasRunning = true;
      else if (s.state && s.state !== "pending") finished += 1;
    }
    return Math.min(96, Math.max(6, Math.round(((finished + (hasRunning ? 0.5 : 0)) / job.steps.length) * 100)));
  }

  const completed = (job.succeeded || 0) + (job.failed || 0);
  return Math.min(96, Math.max(6, Math.round((completed / Math.max(1, job.total)) * 100)));
}

export function renderJobHeader(job) {
  const running = Boolean(job?.running);
  const doneMode = !running && Boolean(job?.finishedAt);

  $("start-btn").disabled = running;
  $("stop-btn").disabled = !running;
  $("pipeline-panel")?.classList.toggle("is-running", running);
  $("console-shell")?.classList.toggle("is-running", running);

  const badge = $("job-badge");
  const doneClass = !doneMode ? "" : job.failed === 0 ? " is-done" : job.succeeded > 0 ? " is-warn" : " is-err";
  badge.className = `job-badge${running ? " is-running" : doneClass}`;
  $("job-badge-text").textContent = running
    ? `Đang chạy ${job.currentIndex}/${job.total}`
    : doneMode
      ? `Xong ${job.succeeded}/${job.total}`
      : "Nhàn rỗi";

  const pct = computeProgressPercent(job);
  $("job-progress-text").textContent = job?.total ? `${job.succeeded + job.failed}/${job.total} · ${pct}%` : "0/0";
  const fill = $("job-progress-fill");
  fill.style.width = `${pct}%`;
  fill.className = `progress-fill${running ? " is-active" : doneMode ? (job.failed === 0 ? " is-done" : job.succeeded > 0 ? " is-warn" : " is-err") : ""}`;

  if (running) {
    const activeStep = Array.isArray(job.steps) ? job.steps.find((s) => s.state === "running") : null;
    const parts = [`Tài khoản ${job.currentIndex}/${job.total}`];
    if (activeStep?.label) parts.push(activeStep.label);
    if (job.currentEmail) parts.push(job.currentEmail);
    $("job-subtitle").textContent = parts.join(" · ");
    document.title = `[${job.currentIndex}/${job.total} · ${pct}%] Buff Token Muse`;
  } else if (job?.finishedAt) {
    $("job-subtitle").textContent = `Lần chạy gần nhất: ${job.succeeded}/${job.total} thành công, ${job.failed} lỗi.`;
    const prefix = job.failed > 0 ? "⚠" : "✓";
    document.title = `${prefix} Xong ${job.succeeded}/${job.total} · Buff Token Muse`;
  } else {
    $("job-subtitle").textContent = "Sẵn sàng nhận lệnh chạy mới.";
    document.title = BASE_TITLE;
  }
}

export function filterAccounts(accounts, query, filter) {
  const q = String(query || "").trim().toLowerCase();
  return accounts.filter((row) => {
    const activated = Boolean(row.activationStatus?.status?.hasCompletedActivation || row.vm?.id);
    const redeemed = Boolean(row.hasRedeemedInviteCode || row.redeemResult?.status === 200);
    if (filter === "activated" && !activated) return false;
    if (filter === "redeemed" && !redeemed) return false;
    if (filter === "unredeemed" && redeemed) return false;
    if (!q) return true;
    return [row.email, row.frlAccountId, row.viewerId, row.vm?.id, row.ownInvite?.code, row.redeemResult?.code]
      .some((v) => String(v || "").toLowerCase().includes(q));
  });
}

function makeActionButton(action, email, label, iconId = "") {
  const btn = el("button", "btn btn-secondary btn-sm");
  btn.type = "button";
  btn.dataset.action = action;
  btn.dataset.email = email;
  if (iconId) btn.append(icon(iconId, "ic ic-xs"), el("span", "", label));
  else btn.textContent = label;
  return btn;
}

function buildEmailCell(row, email) {
  const td = document.createElement("td");
  const wrap = el("div", "cell-primary");
  wrap.append(el("span", "mono email-text", email || "-"));
  if (email) wrap.append(createCopyButton(email, "email", "Sao chép email"));
  td.append(wrap);
  if (row.profile) {
    td.append(el("span", "sub-meta", `${row.profile.first} ${row.profile.last} · ${row.profile.dob}`));
  }
  return td;
}

function buildIdentityCell(row) {
  const td = document.createElement("td");
  td.append(
    el("span", "mono", `Mã ${row.otp || "-"}`),
    el("span", "sub-meta mono", `ID ${row.frlAccountId || "-"}`),
  );
  return td;
}

function buildStatusCell(row) {
  const td = document.createElement("td");
  const act = row.activationStatus?.status;
  const isAdmitted = act?.waitlistStatus === "admitted" || act?.hasCompletedActivation;
  td.append(makeBadge(isAdmitted ? "is-ok" : "is-warn", isAdmitted ? "Đã kích hoạt" : "Chưa xong", true));
  const vmWrap = el("div", "sub-meta-row");
  const vmText = el("span", "sub-meta mono", row.vm?.id ? `${row.vm.id.slice(0, 14)}…` : "-");
  vmText.style.marginTop = "0";
  if (row.vm?.id) vmText.title = row.vm.id;
  vmWrap.append(vmText);
  if (row.vm?.id) vmWrap.append(createCopyButton(row.vm.id, "mã không gian", "Sao chép mã không gian"));
  td.append(vmWrap);
  return td;
}

function buildRedeemCell(row, redeemedOk) {
  const td = document.createElement("td");
  if (redeemedOk) {
    td.append(makeBadge("is-accent mono", row.redeemResult?.code || "Đã nhập"));
  } else if (row.redeemResult) {
    td.append(makeBadge("is-warn mono", `${row.redeemResult.code}: ${row.redeemResult.status}`));
  } else {
    td.append(makeBadge("", "Chưa nhập"));
  }
  return td;
}

function buildOwnInviteCell(row) {
  const td = document.createElement("td");
  if (!row.ownInvite?.code) {
    td.append(makeBadge("", "Chưa có"));
    return td;
  }
  const used = Number(row.ownInvite.useCount) || 0;
  const max = Number(row.ownInvite.maxUses) || 30;
  const ratio = Math.min(100, Math.round((used / Math.max(1, max)) * 100));

  const wrap = el("div", "cell-primary");
  const codeBadge = makeBadge("is-ok mono badge-copyable", row.ownInvite.code);
  codeBadge.dataset.action = "copy";
  codeBadge.dataset.copyValue = row.ownInvite.code;
  codeBadge.dataset.copyLabel = "mã mời";
  codeBadge.title = "Nhấn để sao chép mã mời riêng";
  wrap.append(codeBadge, createCopyButton(row.ownInvite.code, "mã mời", "Sao chép mã mời riêng"));

  const quota = el("div", "mini-quota");
  const bar = el("span", "mini-quota-bar");
  const fill = el("i");
  fill.style.width = `${ratio}%`;
  bar.append(fill);
  quota.append(bar, el("span", "mono", `${used}/${max}`));
  td.append(wrap, quota);
  return td;
}

function buildActionsCell(row, email, mailUrl, redeemedOk) {
  const td = el("td", "col-actions");
  const actWrap = el("div", "row-actions");

  if (!redeemedOk && row.cookieJarPath) actWrap.append(makeActionButton("redeem", email, "Nhập mã"));
  if (!row.ownInvite?.code && row.cookieJarPath) actWrap.append(makeActionButton("activate", email, "Tạo mã"));

  const mailLink = el("a", "btn btn-secondary btn-sm");
  mailLink.href = `${mailUrl}/?to=${encodeURIComponent(email)}`;
  mailLink.target = "_blank";
  mailLink.rel = "noreferrer";
  mailLink.append(icon("ic-mail", "ic ic-xs"), el("span", "", "Hộp thư"));
  actWrap.append(mailLink, makeActionButton("detail", email, "Chi tiết", "ic-eye"));

  td.append(actWrap);
  return td;
}

function buildAccountRow(row, index, mailUrl, freshEmail) {
  const tr = document.createElement("tr");
  const email = row.email || "";
  if (freshEmail && email === freshEmail) tr.className = "is-fresh";
  const redeemedOk = Boolean(row.hasRedeemedInviteCode || row.redeemResult?.status === 200);
  tr.append(
    buildEmailCell(row, email),
    buildIdentityCell(row),
    buildStatusCell(row),
    buildRedeemCell(row, redeemedOk),
    buildOwnInviteCell(row),
    buildActionsCell(row, email, mailUrl, redeemedOk),
  );
  return tr;
}

function buildPageSequence(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const pages = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) pages.push("…");
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < total - 1) pages.push("…");
  pages.push(total);
  return pages;
}

function renderPagination(currentPage, totalPages, startIdx, endIdx, totalFiltered) {
  const footer = $("table-footer");
  const info = $("page-info-text");
  const nav = $("pagination");
  if (!footer || !info || !nav) return;

  if (totalFiltered === 0) {
    footer.hidden = true;
    return;
  }

  footer.hidden = false;
  info.textContent = `Hiển thị ${startIdx + 1}–${endIdx} / ${totalFiltered} tài khoản`;

  const frag = document.createDocumentFragment();
  const prevBtn = el("button", "page-btn", "‹");
  prevBtn.type = "button";
  prevBtn.dataset.page = String(Math.max(1, currentPage - 1));
  prevBtn.disabled = currentPage <= 1;
  prevBtn.setAttribute("aria-label", "Trang trước");
  frag.append(prevBtn);

  for (const item of buildPageSequence(currentPage, totalPages)) {
    if (item === "…") {
      frag.append(el("span", "page-ellipsis", "…"));
    } else {
      const btn = el("button", `page-btn${item === currentPage ? " is-active" : ""}`, String(item));
      btn.type = "button";
      btn.dataset.page = String(item);
      if (item === currentPage) btn.setAttribute("aria-current", "page");
      frag.append(btn);
    }
  }

  const nextBtn = el("button", "page-btn", "›");
  nextBtn.type = "button";
  nextBtn.dataset.page = String(Math.min(totalPages, currentPage + 1));
  nextBtn.disabled = currentPage >= totalPages;
  nextBtn.setAttribute("aria-label", "Trang sau");
  frag.append(nextBtn);

  nav.replaceChildren(frag);
}

export function renderAccountsTable({ accounts, query, filter, mailUrl, freshEmail = "", page = 1, pageSize = 10 }) {
  const accountsChanged = accounts !== lastAccountsRef;
  const renderKey = `${query}|${filter}|${mailUrl}|${freshEmail}|${accounts.length}|${page}|${pageSize}`;
  if (!accountsChanged && renderKey === lastTableKey) return { page, totalPages: 1 };
  lastAccountsRef = accounts;
  lastTableKey = renderKey;

  if (accountsChanged) renderSummary(accounts);
  const rows = filterAccounts(accounts, query, filter);

  const size = Math.max(1, Number(pageSize) || 10);
  const totalPages = Math.max(1, Math.ceil(rows.length / size));
  const safePage = Math.min(totalPages, Math.max(1, Number(page) || 1));
  const startIdx = (safePage - 1) * size;
  const endIdx = Math.min(rows.length, startIdx + size);
  const pageRows = rows.slice(startIdx, endIdx);

  $("accounts-count-badge").textContent = rows.length === accounts.length
    ? `${accounts.length} tài khoản`
    : `${rows.length}/${accounts.length}`;

  const emptyEl = $("empty-accounts");
  const resetBtn = $("reset-filter-btn");
  emptyEl.hidden = rows.length > 0;
  if (!rows.length) {
    const hasFilter = accounts.length > 0;
    $("empty-title").textContent = hasFilter ? "Không tìm thấy tài khoản phù hợp" : "Chưa có tài khoản nào";
    $("empty-desc").textContent = hasFilter
      ? "Thử đổi từ khóa tìm kiếm hoặc chuyển tab lọc trạng thái."
      : 'Nhấn "Bắt đầu chạy" để tạo và kích hoạt tài khoản đầu tiên.';
    if (resetBtn) resetBtn.hidden = !hasFilter;
  }

  const frag = document.createDocumentFragment();
  pageRows.forEach((row, i) => frag.append(buildAccountRow(row, i, mailUrl, freshEmail)));
  $("accounts-tbody").replaceChildren(frag);
  renderPagination(safePage, totalPages, startIdx, endIdx, rows.length);
  return { page: safePage, totalPages };
}

export function openRedeemDialog(row, defaultCode, proxy) {
  $("redeem-target-email").textContent = row.email;
  $("redeem-code-input").value = defaultCode || "65ORSA";
  const safeProxy = maskProxyDisplay(proxy);
  $("redeem-proxy-note").textContent = safeProxy ? `Gửi qua proxy: ${safeProxy}` : "Gửi trực tiếp không qua proxy";
  $("redeem-error").hidden = true;
  $("redeem-dialog").showModal();
  $("redeem-code-input").focus();
}

export function openDetailDialog(row) {
  $("detail-title").textContent = row.email || "Chi tiết tài khoản";
  $("detail-sub").textContent = row.createdAt ? `Tạo lúc ${new Date(row.createdAt).toLocaleString("vi-VN")}` : "Dữ liệu phiên & kích hoạt";

  const pairs = [
    ["Mã tài khoản", row.frlAccountId || "-"],
    ["Mã không gian", row.vm?.id || "-"],
    ["Mã mời riêng", row.ownInvite?.code || "-"],
    ["Tệp phiên", row.cookieJarPath ? row.cookieJarPath.split(/[\\/]/).pop() : "Không lưu"],
  ];
  const frag = document.createDocumentFragment();
  for (const [label, value] of pairs) {
    const kv = el("div", "detail-kv");
    kv.append(el("span", "", label), el("strong", "mono", value));
    frag.append(kv);
  }
  $("detail-summary").replaceChildren(frag);
  $("detail-copy-link-btn").hidden = !row.ownInvite?.inviteLink;
  $("detail-json").textContent = JSON.stringify(row, null, 2);
  $("detail-dialog").showModal();
}

export function renderDomainsDialog(mail) {
  const body = $("domains-body");
  if (!mail) {
    $("domains-summary-text").textContent = "Chưa có dữ liệu Worker Mail.";
    body.replaceChildren();
    return;
  }

  const dead = mail.deadDomains || [];
  const healthy = mail.healthyDomains || [];
  $("domains-summary-text").textContent = `${mail.domainCount}/${mail.totalDomains} domain MX hoạt động · lọc ${dead.length} domain lỗi`;

  const frag = document.createDocumentFragment();
  if (dead.length) {
    frag.append(el("h4", "domain-group-title", `Domain bị lọc tự động (${dead.length})`));
    const wrap = el("div", "domain-chips");
    for (const item of dead) {
      wrap.append(el("span", "domain-chip is-err", `${item.domain} (${item.reason || "ERR"})`));
    }
    frag.append(wrap);
  }
  if (healthy.length) {
    frag.append(el("h4", "domain-group-title", `Domain MX sẵn sàng (${healthy.length})`));
    const wrap = el("div", "domain-chips");
    for (const domain of healthy) wrap.append(el("span", "domain-chip", domain));
    frag.append(wrap);
  }
  body.replaceChildren(frag);
}
