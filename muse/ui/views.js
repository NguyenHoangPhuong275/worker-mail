import { $, createCopyButton, el, icon } from "./dom.js";

const MAX_LOG_LINES = 200;
const EMPTY_LOG_TEXT = "Chờ lệnh chạy để ghi nhật ký theo thời gian thực…";

function makeBadge(className, label, withDot = false) {
  const span = el("span", `badge ${className}`);
  if (withDot) span.append(el("i", "badge-dot-sm"));
  span.append(label);
  return span;
}

function buildLogLine(entry) {
  const time = entry.ts ? new Date(entry.ts).toLocaleTimeString("vi-VN") : "--:--:--";
  const row = el("div", `log-line is-${entry.level || "info"}`);
  row.append(el("span", "log-ts", `[${time}]`), el("span", "log-msg", entry.text));
  return row;
}

/** Incremental O(1) console renderer avoiding full DOM rebuilds on every SSE log event. */
export function createLogConsole(box, countEl) {
  let hiddenCount = 0;
  let lastJobId = null;
  let visibleCount = 0;
  let renderedSignature = "";

  function updateCount(n) {
    visibleCount = n;
    countEl.textContent = `${n} dòng`;
  }

  function stickToBottom(shouldStick) {
    if (shouldStick || box.scrollTop === 0) box.scrollTop = box.scrollHeight;
  }

  function showEmpty() {
    box.replaceChildren(el("div", "log-empty", EMPTY_LOG_TEXT));
    updateCount(0);
  }

  function renderFull(logs) {
    const visible = logs.slice(hiddenCount);
    const shouldStick = box.scrollHeight - box.scrollTop - box.clientHeight < 36;
    if (!visible.length) {
      showEmpty();
      return;
    }
    const frag = document.createDocumentFragment();
    for (const entry of visible) frag.append(buildLogLine(entry));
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
    const shouldStick = box.scrollHeight - box.scrollTop - box.clientHeight < 36;
    if (visibleCount === 0) box.replaceChildren();
    box.append(buildLogLine(entry));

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

  return { sync, append, clear };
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

  $("stat-total").textContent = String(total);
  $("stat-total-meta").textContent = total ? "Lưu trong accounts.jsonl" : "Chưa có dữ liệu";
  $("stat-activated").textContent = String(activated);
  $("stat-activated-pct").textContent = total ? `${Math.round((activated / total) * 100)}%` : "0%";
  $("stat-redeemed").textContent = String(redeemed);
  $("stat-redeemed-meta").textContent = `${redeemed}/${total} đã buff`;
  $("stat-own-invite").textContent = String(ownCount);
  $("stat-own-uses").textContent = `${usedTotal}/${maxTotal} lượt`;
}

export function renderProxy(info) {
  const pill = $("proxy-pill");
  const text = $("proxy-status-text");
  if (!info) {
    pill.className = "status-pill";
    text.textContent = "Proxy chưa kiểm tra";
    text.title = "";
    return;
  }
  if (info.query) {
    pill.className = "status-pill is-ok";
    text.textContent = `${info.query} · ${info.countryCode}`;
    text.title = `Proxy IP: ${info.query} (${info.countryCode} · ${info.isp})`;
  } else {
    pill.className = "status-pill is-err";
    text.textContent = "Proxy lỗi (502)";
    text.title = `Proxy ${info.proxy || ""} không phản hồi`;
  }
}

export function renderMailStatus(workerMail) {
  const mailPill = $("mail-pill");
  const statusText = $("mail-status-text");
  const deadBtn = $("dead-domains-btn");

  if (workerMail?.ok) {
    const dead = workerMail.deadDomains || [];
    mailPill.className = dead.length ? "status-pill is-warn" : "status-pill is-ok";
    statusText.textContent = dead.length
      ? `Mail: ${workerMail.domainCount}/${workerMail.totalDomains} MX`
      : `Mail: OK · ${workerMail.domainCount} MX`;
    statusText.title = dead.length
      ? `Đã lọc ${dead.length} domain lỗi: ${dead.map((d) => `${d.domain} (${d.reason})`).join(", ")}`
      : `${workerMail.domainCount} domain hoạt động bình thường`;
    deadBtn.hidden = dead.length === 0;
    if (dead.length) deadBtn.textContent = `${dead.length} lỗi`;
  } else {
    mailPill.className = "status-pill is-err";
    statusText.textContent = "Mail: Mất kết nối";
    statusText.title = "";
    deadBtn.hidden = true;
  }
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

  const badge = $("job-badge");
  badge.className = `job-badge${running ? " is-running" : doneMode ? " is-done" : ""}`;
  $("job-badge-text").textContent = running
    ? `Đang chạy ${job.currentIndex}/${job.total}`
    : doneMode
      ? `Xong ${job.succeeded}/${job.total}`
      : "Nhàn rỗi";

  const pct = computeProgressPercent(job);
  $("job-progress-text").textContent = job?.total ? `${job.succeeded + job.failed}/${job.total} · ${pct}%` : "0/0";
  const fill = $("job-progress-fill");
  fill.style.width = `${pct}%`;
  fill.className = `progress-fill${doneMode ? (job.failed > 0 ? " is-warn" : " is-done") : ""}`;

  if (running) {
    $("job-subtitle").textContent = job.currentEmail
      ? `Tài khoản ${job.currentIndex}/${job.total}: ${job.currentEmail}`
      : `Đang khởi tạo tài khoản ${job.currentIndex}/${job.total}…`;
  } else if (job?.finishedAt) {
    $("job-subtitle").textContent = `Lần chạy gần nhất: ${job.succeeded}/${job.total} thành công, ${job.failed} lỗi.`;
  } else {
    $("job-subtitle").textContent = "Sẵn sàng nhận lệnh chạy mới.";
  }
}

function filterAccounts(accounts, query, filter) {
  const q = query.trim().toLowerCase();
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

function buildAccountRow(row, mailUrl) {
  const tr = document.createElement("tr");
  const email = row.email || "";

  // 1. Tài khoản
  const tdEmail = document.createElement("td");
  const emailWrap = el("div", "cell-primary");
  emailWrap.append(el("span", "mono email-text", email || "-"));
  if (email) emailWrap.append(createCopyButton(email, "email", "Copy email"));
  tdEmail.append(emailWrap);
  if (row.profile) {
    tdEmail.append(el("span", "sub-meta", `${row.profile.first} ${row.profile.last} · ${row.profile.dob}`));
  }

  // 2. OTP & Định danh
  const tdIds = document.createElement("td");
  tdIds.append(
    el("span", "mono", `OTP ${row.otp || "-"}`),
    el("span", "sub-meta mono", `FRL ${row.frlAccountId || "-"}`),
  );

  // 3. Trạng thái & VM
  const tdStatus = document.createElement("td");
  const act = row.activationStatus?.status;
  const isAdmitted = act?.waitlistStatus === "admitted" || act?.hasCompletedActivation;
  tdStatus.append(makeBadge(isAdmitted ? "is-ok" : "is-warn", isAdmitted ? "Đã kích hoạt" : "Chưa xong", true));
  const vmText = el("span", "sub-meta mono", `VM ${row.vm?.id ? `${row.vm.id.slice(0, 14)}…` : "-"}`);
  if (row.vm?.id) vmText.title = row.vm.id;
  tdStatus.append(vmText);

  // 4. Mã đã nhập
  const tdRedeem = document.createElement("td");
  const redeemedOk = Boolean(row.hasRedeemedInviteCode || row.redeemResult?.status === 200);
  if (redeemedOk) {
    tdRedeem.append(makeBadge("is-accent mono", row.redeemResult?.code || "Đã nhập"));
  } else if (row.redeemResult) {
    tdRedeem.append(makeBadge("is-warn mono", `${row.redeemResult.code}: ${row.redeemResult.status}`));
  } else {
    tdRedeem.append(makeBadge("", "Chưa nhập"));
  }

  // 5. Mã mời riêng
  const tdOwn = document.createElement("td");
  if (row.ownInvite?.code) {
    const wrap = el("div", "cell-primary");
    wrap.append(makeBadge("is-ok mono", row.ownInvite.code), createCopyButton(row.ownInvite.code, "mã mời", "Copy mã mời riêng"));
    tdOwn.append(wrap, el("span", "sub-meta", `${row.ownInvite.useCount ?? 0}/${row.ownInvite.maxUses ?? 30} lượt`));
  } else {
    tdOwn.append(makeBadge("", "Chưa có"));
  }

  // 6. Thao tác (delegated via data-action + data-email)
  const tdActions = el("td", "col-actions");
  const actWrap = el("div", "row-actions");

  if (!redeemedOk && row.cookieJarPath) {
    const btn = el("button", "btn btn-secondary btn-sm", "Nhập mã");
    btn.type = "button";
    btn.dataset.action = "redeem";
    btn.dataset.email = email;
    actWrap.append(btn);
  }
  if (!row.ownInvite?.code && row.cookieJarPath) {
    const btn = el("button", "btn btn-secondary btn-sm", "Tạo mã");
    btn.type = "button";
    btn.dataset.action = "activate";
    btn.dataset.email = email;
    actWrap.append(btn);
  }

  const mailLink = el("a", "btn btn-secondary btn-sm");
  mailLink.href = `${mailUrl}/?to=${encodeURIComponent(email)}`;
  mailLink.target = "_blank";
  mailLink.rel = "noreferrer";
  mailLink.append(icon("ic-mail", "ic ic-xs"), el("span", "", "Hộp thư"));
  actWrap.append(mailLink);

  const detailBtn = el("button", "btn btn-secondary btn-sm");
  detailBtn.type = "button";
  detailBtn.dataset.action = "detail";
  detailBtn.dataset.email = email;
  detailBtn.append(icon("ic-eye", "ic ic-xs"), el("span", "", "Chi tiết"));
  actWrap.append(detailBtn);

  tdActions.append(actWrap);
  tr.append(tdEmail, tdIds, tdStatus, tdRedeem, tdOwn, tdActions);
  return tr;
}

export function renderAccountsTable({ accounts, query, filter, mailUrl }) {
  renderSummary(accounts);
  const rows = filterAccounts(accounts, query, filter);

  $("accounts-count-badge").textContent = rows.length === accounts.length
    ? `${accounts.length} tài khoản`
    : `${rows.length}/${accounts.length}`;

  const emptyEl = $("empty-accounts");
  emptyEl.hidden = rows.length > 0;
  if (!rows.length) {
    $("empty-title").textContent = accounts.length ? "Không tìm thấy tài khoản phù hợp" : "Chưa có tài khoản nào";
    $("empty-desc").textContent = accounts.length
      ? "Thử đổi từ khóa tìm kiếm hoặc chuyển tab lọc trạng thái."
      : 'Nhấn "Bắt đầu chạy" để tạo và kích hoạt tài khoản đầu tiên.';
  }

  const frag = document.createDocumentFragment();
  for (const row of rows) frag.append(buildAccountRow(row, mailUrl));
  $("accounts-tbody").replaceChildren(frag);
}

export function openRedeemDialog(row, defaultCode, proxy) {
  $("redeem-target-email").textContent = row.email;
  $("redeem-code-input").value = defaultCode || "65ORSA";
  $("redeem-proxy-note").textContent = proxy ? `Gửi qua proxy: ${proxy}` : "Gửi trực tiếp không qua proxy";
  $("redeem-error").hidden = true;
  $("redeem-dialog").showModal();
  $("redeem-code-input").focus();
}

export function openDetailDialog(row) {
  $("detail-title").textContent = row.email || "Chi tiết tài khoản";
  $("detail-sub").textContent = row.createdAt ? `Tạo lúc ${new Date(row.createdAt).toLocaleString("vi-VN")}` : "Dữ liệu phiên & kích hoạt";

  const pairs = [
    ["FRL Account ID", row.frlAccountId || "-"],
    ["VM ID", row.vm?.id || "-"],
    ["Mã mời riêng", row.ownInvite?.code || "-"],
    ["File Cookie", row.cookieJarPath ? row.cookieJarPath.split(/[\\/]/).pop() : "Không lưu"],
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
