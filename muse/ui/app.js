const $ = (id) => document.getElementById(id);

const state = {
  accounts: [],
  job: null,
  mailUrl: "http://127.0.0.1:8787",
  stepsMeta: [],
  toastTimer: 0,
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function toast(msg) {
  const node = $("toast");
  node.textContent = msg;
  node.classList.add("is-visible");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => node.classList.remove("is-visible"), 2400);
}

async function copyText(value, label) {
  try {
    await navigator.clipboard.writeText(value);
    toast(`Đã sao chép ${label}: ${value}`);
  } catch {
    toast("Không thể tự sao chép.");
  }
}

async function apiJson(path, options) {
  const res = await fetch(path, options);
  const body = await res.json().catch(() => ({}));
  return { res, body };
}

function renderSummary(accounts) {
  const total = accounts.length;
  const activated = accounts.filter((a) => a.activationStatus?.status?.hasCompletedActivation || a.vm?.id).length;
  const redeemed = accounts.filter((a) => a.hasRedeemedInviteCode || a.redeemResult?.status === 200).length;
  const own = accounts.filter((a) => Boolean(a.ownInvite?.code)).length;
  $("stat-total").textContent = String(total);
  $("stat-activated").textContent = String(activated);
  $("stat-redeemed").textContent = String(redeemed);
  $("stat-own-invite").textContent = String(own);
}

function renderProxy(info) {
  const pill = $("proxy-pill");
  const text = $("proxy-status-text");
  if (!info) {
    pill.className = "status-pill";
    text.textContent = "Proxy chưa kiểm tra";
    return;
  }
  if (info.query) {
    pill.className = "status-pill is-ok";
    text.textContent = `Proxy IP: ${info.query} (${info.countryCode} · ${info.isp})`;
  } else {
    pill.className = "status-pill is-err";
    text.textContent = `Proxy ${info.proxy || ""} không phản hồi (502)`;
  }
}

function renderStepper(steps) {
  const list = $("stepper");
  list.replaceChildren();
  (steps || state.stepsMeta).forEach((step, idx) => {
    const item = el("li", `step-item is-${step.state || "pending"}`);
    item.append(el("span", "step-title", `${idx + 1}. ${step.label}`));
    item.append(el("span", "step-detail", step.detail || step.state || "pending"));
    list.append(item);
  });
}

function renderLogs(logs) {
  const box = $("log-box");
  box.replaceChildren();
  for (const entry of logs || []) {
    const time = entry.ts ? new Date(entry.ts).toLocaleTimeString("vi-VN") : "";
    const line = el("div", `log-line is-${entry.level || "info"}`, `[${time}] ${entry.text}`);
    box.append(line);
  }
  box.scrollTop = box.scrollHeight;
}

function renderJob(job) {
  state.job = job;
  const running = Boolean(job?.running);
  $("start-btn").disabled = running;
  $("stop-btn").disabled = !running;
  const badge = $("job-badge");
  badge.className = "job-badge" + (running ? " is-running" : "");
  badge.textContent = running ? `Đang chạy ${job.currentIndex}/${job.total}` : "Nhàn rỗi";

  if (running) {
    $("job-subtitle").textContent = job.currentEmail
      ? `Tài khoản ${job.currentIndex}/${job.total}: ${job.currentEmail}`
      : `Đang khởi tạo tài khoản ${job.currentIndex}/${job.total}…`;
  } else if (job?.finishedAt) {
    $("job-subtitle").textContent = `Lần chạy gần nhất: ${job.succeeded}/${job.total} thành công, ${job.failed} lỗi.`;
  } else {
    $("job-subtitle").textContent = "Sẵn sàng nhận lệnh chạy mới.";
  }

  renderStepper(job?.steps);
  if (job?.logs) renderLogs(job.logs);
}

function filteredAccounts() {
  const q = $("search-input").value.trim().toLowerCase();
  const filter = $("filter-select").value;
  return state.accounts.filter((row) => {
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

function renderAccounts() {
  renderSummary(state.accounts);
  const rows = filteredAccounts();
  const tbody = $("accounts-tbody");
  tbody.replaceChildren();
  $("empty-accounts").hidden = rows.length > 0;

  for (const row of rows) {
    const tr = document.createElement("tr");

    // 1. Email & profile
    const tdEmail = document.createElement("td");
    const emailWrap = el("div", "inline-copy");
    emailWrap.append(el("span", "mono", row.email || "-"));
    if (row.email) {
      const copyBtn = el("button", "btn btn-secondary btn-sm", "Copy");
      copyBtn.type = "button";
      copyBtn.addEventListener("click", () => copyText(row.email, "email"));
      emailWrap.append(copyBtn);
    }
    tdEmail.append(emailWrap);
    if (row.profile) {
      tdEmail.append(el("span", "sub-meta", `${row.profile.first} ${row.profile.last} · ${row.profile.dob}`));
    }

    // 2. OTP & IDs
    const tdIds = document.createElement("td");
    tdIds.append(el("span", "mono", `OTP: ${row.otp || "-"}`));
    tdIds.append(el("span", "sub-meta mono", `FRL: ${row.frlAccountId || "-"}`));

    // 3. Status & VM
    const tdStatus = document.createElement("td");
    const act = row.activationStatus?.status;
    const isAdmitted = act?.waitlistStatus === "admitted" || act?.hasCompletedActivation;
    const badge = el("span", `badge ${isAdmitted ? "is-ok" : "is-warn"}`, isAdmitted ? "admitted / active" : "chưa xong");
    tdStatus.append(badge);
    tdStatus.append(el("span", "sub-meta mono", `VM: ${row.vm?.id ? row.vm.id.slice(0, 18) + "…" : "-"}`));

    // 4. Redeemed invite
    const tdRedeem = document.createElement("td");
    const redeemedOk = Boolean(row.hasRedeemedInviteCode || row.redeemResult?.status === 200);
    if (redeemedOk) {
      tdRedeem.append(el("span", "badge is-blue", row.redeemResult?.code ? `Đã nhập: ${row.redeemResult.code}` : "Đã nhập"));
    } else if (row.redeemResult) {
      tdRedeem.append(el("span", "badge is-warn", `${row.redeemResult.code}: ${row.redeemResult.status}`));
    } else {
      tdRedeem.append(el("span", "badge", "Chưa nhập"));
    }

    // 5. Own invite code
    const tdOwn = document.createElement("td");
    if (row.ownInvite?.code) {
      const wrap = el("div", "inline-copy");
      wrap.append(el("span", "badge is-ok mono", row.ownInvite.code));
      const copyOwn = el("button", "btn btn-secondary btn-sm", "Copy");
      copyOwn.type = "button";
      copyOwn.addEventListener("click", () => copyText(row.ownInvite.code, "mã mời"));
      wrap.append(copyOwn);
      tdOwn.append(wrap);
      tdOwn.append(el("span", "sub-meta", `${row.ownInvite.useCount ?? 0}/${row.ownInvite.maxUses ?? 30} lượt`));
    } else {
      tdOwn.append(el("span", "badge", "Chưa kích hoạt"));
    }

    // 6. Actions
    const tdActions = document.createElement("td");
    const actWrap = el("div", "row-actions");

    if (!redeemedOk && row.cookieJarPath) {
      const redeemBtn = el("button", "btn btn-secondary btn-sm", "Nhập mã");
      redeemBtn.type = "button";
      redeemBtn.addEventListener("click", () => handleRedeemAccount(row, redeemBtn));
      actWrap.append(redeemBtn);
    }
    if (!row.ownInvite?.code && row.cookieJarPath) {
      const ownBtn = el("button", "btn btn-secondary btn-sm", "Tạo mã riêng");
      ownBtn.type = "button";
      ownBtn.addEventListener("click", () => handleActivateOwnInvite(row, ownBtn));
      actWrap.append(ownBtn);
    }

    const mailLink = el("a", "btn btn-secondary btn-sm", "Hộp thư");
    mailLink.href = `${state.mailUrl}/?to=${encodeURIComponent(row.email || "")}`;
    mailLink.target = "_blank";
    mailLink.rel = "noreferrer";
    actWrap.append(mailLink);

    const detailBtn = el("button", "btn btn-secondary btn-sm", "Chi tiết");
    detailBtn.type = "button";
    detailBtn.addEventListener("click", () => {
      $("detail-title").textContent = row.email || "Chi tiết tài khoản";
      $("detail-json").textContent = JSON.stringify(row, null, 2);
      $("detail-dialog").showModal();
    });
    actWrap.append(detailBtn);

    tdActions.append(actWrap);
    tr.append(tdEmail, tdIds, tdStatus, tdRedeem, tdOwn, tdActions);
    tbody.append(tr);
  }
}

async function handleRedeemAccount(row, button) {
  const defaultCode = $("input-invite").value.trim() || "65ORSA";
  const code = window.prompt(`Nhập mã mời cho ${row.email}:`, defaultCode);
  if (!code || !code.trim()) return;
  button.disabled = true;
  try {
    const { res, body } = await apiJson("/api/muse/accounts/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: row.email, inviteCode: code.trim(), proxy: $("input-proxy").value.trim() }),
    });
    if (res.ok && body.ok) {
      toast(`Đã nhập mã ${code.trim()} thành công cho ${row.email}`);
    } else {
      toast(`Nhập mã thất bại: ${body.result?.body?.detail || body.error || res.status}`);
    }
  } finally {
    button.disabled = false;
  }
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

async function refreshStatus() {
  const { body } = await apiJson("/api/muse/status");
  if (!body?.ok) return;
  state.stepsMeta = body.stepsMeta || [];
  state.mailUrl = body.workerMail?.url || state.mailUrl;
  $("mail-open-link").href = state.mailUrl;

  const mailPill = $("mail-pill");
  if (body.workerMail?.ok) {
    const dead = body.workerMail.deadDomains || [];
    mailPill.className = dead.length ? "status-pill is-warn" : "status-pill is-ok";
    $("mail-status-text").textContent = dead.length
      ? `Worker Mail: ${body.workerMail.domainCount}/${body.workerMail.totalDomains} domain (lọc ${dead.length} lỗi: ${dead.map((d) => d.domain).join(", ")})`
      : `Worker Mail: OK · ${body.workerMail.domainCount} domain`;
  } else {
    mailPill.className = "status-pill is-err";
    $("mail-status-text").textContent = "Worker Mail: Mất kết nối";
  }

  if (body.proxy?.info) renderProxy(body.proxy.info);
  renderJob(body.job);
}

async function checkProxy() {
  const btn = $("check-proxy-btn");
  btn.disabled = true;
  $("proxy-status-text").textContent = "Đang kiểm tra proxy…";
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

function connectEvents() {
  const source = new EventSource("/api/muse/events");
  source.addEventListener("snapshot", (event) => {
    const data = JSON.parse(event.data);
    state.accounts = data.accounts || [];
    if (data.proxy) renderProxy(data.proxy);
    renderJob(data.job);
    renderAccounts();
  });
  source.addEventListener("job_started", (event) => renderJob(JSON.parse(event.data)));
  source.addEventListener("job_progress", (event) => renderJob(JSON.parse(event.data)));
  source.addEventListener("step", (event) => {
    const payload = JSON.parse(event.data);
    if (state.job) {
      state.job.currentIndex = payload.currentIndex;
      state.job.currentEmail = payload.currentEmail;
      state.job.steps = payload.steps;
      renderJob(state.job);
    }
  });
  source.addEventListener("log", (event) => {
    const entry = JSON.parse(event.data);
    if (state.job) {
      state.job.logs = [...(state.job.logs || []), entry].slice(-200);
      renderLogs(state.job.logs);
    }
  });
  source.addEventListener("account_done", (event) => {
    const data = JSON.parse(event.data);
    state.accounts = data.accounts || [];
    renderJob(data.job);
    renderAccounts();
  });
  source.addEventListener("account_fail", (event) => renderJob(JSON.parse(event.data).job));
  source.addEventListener("job_done", (event) => {
    const data = JSON.parse(event.data);
    state.accounts = data.accounts || [];
    renderJob(data.job);
    renderAccounts();
  });
  source.addEventListener("accounts_updated", (event) => {
    const data = JSON.parse(event.data);
    state.accounts = data.accounts || [];
    renderAccounts();
  });
  source.addEventListener("proxy", (event) => renderProxy(JSON.parse(event.data)));
}

$("run-form").addEventListener("submit", async (event) => {
  event.preventDefault();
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
  if (!res.ok) toast(body.error || "Không thể khởi chạy.");
});

$("stop-btn").addEventListener("click", async () => {
  await apiJson("/api/muse/stop", { method: "POST" });
});

$("check-proxy-btn").addEventListener("click", checkProxy);
$("search-input").addEventListener("input", renderAccounts);
$("filter-select").addEventListener("change", renderAccounts);
$("detail-close").addEventListener("click", () => $("detail-dialog").close());

await refreshStatus();
connectEvents();
