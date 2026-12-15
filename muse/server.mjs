import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkerMailClient, loadWorkerMailConfig } from "./mail-client.mjs";
import { createMuseHttpClient, maskProxyUrl, validateProxyUrl } from "./http-client.mjs";
import {
  FLOW_STEPS,
  activateOwnInviteCode,
  fetchAccountVerification,
  redeemInviteCode,
  runConcurrentBatch,
  runMuseAccount,
} from "./muse-flow.mjs";
import { DEFAULT_MUSE_PATHS, runManagedAccount } from "./runner.mjs";
import { accountsToCsv, createAccountStore, summarizeAccounts } from "./store.mjs";

const MAX_JOB_LOGS = 50;

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
});

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
}

function resolveRequestProxy(raw, fallback) {
  try {
    return validateProxyUrl(raw !== undefined ? raw : fallback);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
}

async function readJsonBody(req, limit = 65536) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > limit) throw new Error("Request body too large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function emptyJobState() {
  return {
    running: false,
    stopRequested: false,
    id: null,
    total: 0,
    concurrency: 1,
    currentIndex: 0,
    succeeded: 0,
    failed: 0,
    currentEmail: null,
    steps: FLOW_STEPS.map((s) => ({ ...s, state: "pending", detail: "" })),
    logs: [],
    startedAt: null,
    finishedAt: null,
  };
}

function normalizeRunParams(params, defaultProxy) {
  return {
    count: Math.min(50, Math.max(1, Number(params.count) || 1)),
    concurrency: Math.min(5, Math.max(1, Number(params.concurrency) || 1)),
    inviteCode: String(params.inviteCode || "").trim(),
    activateOwnInvite: params.activateOwnInvite !== false,
    proxy: validateProxyUrl(params.proxy !== undefined ? params.proxy : defaultProxy),
    region: String(params.region || "JP").trim().toUpperCase() || "JP",
    saveCookies: params.saveCookies !== false,
  };
}

const REGION_LABELS = Object.freeze({
  JP: "Nhật Bản",
  US: "Mỹ",
  GB: "Anh",
  SG: "Singapore",
  KR: "Hàn Quốc",
  VN: "Việt Nam",
});

function formatProxyHost(proxy) {
  const masked = maskProxyUrl(proxy);
  return masked ? masked.replace(/^https?:\/\//i, "") : "";
}

function humanizeRunError(error) {
  const msg = String(error?.message || error || "Đã xảy ra sự cố không xác định").trim();
  if (/Proxy CONNECT failed \((\d+)\)/i.test(msg)) {
    return "Không thể kết nối qua mạng proxy, vui lòng kiểm tra lại proxy đầu ra";
  }
  if (/Proxy CONNECT timeout|Request timeout/i.test(msg)) {
    return "Quá thời gian chờ phản hồi từ máy chủ";
  }
  if (/Proxy CONNECT aborted|Request aborted|OTP wait aborted/i.test(msg)) {
    return "Đã dừng xử lý theo yêu cầu";
  }
  if (/Timed out waiting for OTP email/i.test(msg)) {
    return "Quá 60 giây chưa nhận được thư chứa mã xác nhận";
  }
  if (/ECONNRESET|EPIPE|ECONNABORTED/i.test(msg)) {
    return "Đường truyền mạng bị gián đoạn giữa chừng";
  }
  return msg;
}

function parseLogEntry(rawText, level = "info", meta = {}) {
  let tag = meta.tag || "";
  let text = String(rawText || "");
  if (!tag) {
    const match = text.match(/^\[([A-Z]{2,6})\]\s*(.*)$/);
    if (match) {
      tag = match[1];
      text = match[2];
    }
  } else {
    text = text.replace(new RegExp(`^\\[${tag}\\]\\s*`), "");
  }
  return {
    ts: new Date().toISOString(),
    level: meta.level || level || "info",
    tag: tag || "SYS",
    ...(meta.worker ? { worker: meta.worker } : {}),
    text,
  };
}

function formatBlockedError(error, ipInfo, ipStats) {
  const base = humanizeRunError(error).replace(/,\s*(?:nên|cần|hãy)\s+đổi IP.*$/i, "");
  if (!ipInfo?.query) return humanizeRunError(error);
  const flaggedProxy = ipInfo.isProxy === true || ipInfo.proxy === true;
  const parts = [];
  if (ipInfo.isp) parts.push(ipInfo.isp);
  if (ipInfo.hosting) parts.push("trung tâm dữ liệu");
  if (flaggedProxy) parts.push("mạng Proxy/VPN");
  if (ipStats?.ok > 0) parts.push(`đã tạo ${ipStats.ok} tài khoản`);
  const detail = parts.length ? ` (${parts.join(" · ")})` : "";
  const advice = (ipInfo.hosting || flaggedProxy) ? "hãy đổi sang IP dân cư sạch" : "hãy đổi IP mạng";
  return `${base} trên IP ${ipInfo.query}${detail}, ${advice}`;
}

function formatBatchSummary(job, durationSec) {
  if (job.failed === 0) {
    return `Hoàn tất đợt chạy: ${job.succeeded}/${job.total} tài khoản thành công trong ${durationSec} giây`;
  }
  if (job.succeeded > 0) {
    return `Kết thúc đợt chạy: ${job.succeeded}/${job.total} thành công · ${job.failed} không đạt (${durationSec} giây)`;
  }
  return `Kết thúc đợt chạy: chưa tạo được tài khoản nào · ${job.failed} lỗi (${durationSec} giây)`;
}

/** Manages batch execution, cancellation via AbortController, and SSE event broadcasting. */
function createJobRunner({
  accountStore,
  cookiesDir,
  defaultProxy,
  mailClient,
  createHttpClient,
  runAccountFn,
  refreshProxyInfo,
  getProxyInfo,
  emit,
}) {
  let activeJob = emptyJobState();
  let controller = null;
  const ipUsage = new Map();

  function trackIp(ip, field) {
    if (!ip) return null;
    const stats = ipUsage.get(ip) || { ok: 0, fail: 0 };
    stats[field] += 1;
    ipUsage.set(ip, stats);
    if (ipUsage.size > 100) {
      const oldest = ipUsage.keys().next().value;
      if (oldest) ipUsage.delete(oldest);
    }
    return stats;
  }

  function pushLog(text, level = "info", meta = {}) {
    const entry = parseLogEntry(text, level, meta);
    activeJob.logs.push(entry);
    if (activeJob.logs.length > MAX_JOB_LOGS) activeJob.logs.shift();
    emit("log", entry);
  }

  function resetSteps() {
    activeJob.steps = FLOW_STEPS.map((s) => ({ ...s, state: "pending", detail: "" }));
  }

  function updateStepProgress({ stepId, state, detail }) {
    if (stepId === "mail" && state === "done" && detail) activeJob.currentEmail = detail;
    const target = activeJob.steps.find((s) => s.id === stepId);
    if (target) {
      target.state = state;
      if (detail !== undefined) target.detail = detail;
    }
    emit("step", {
      currentIndex: activeJob.currentIndex,
      currentEmail: activeJob.currentEmail,
      steps: activeJob.steps,
    });
  }

  async function executeAccountTask(index, cfg) {
    const worker = cfg.concurrency > 1 ? index : null;
    activeJob.currentIndex = Math.max(activeJob.currentIndex, index);
    if (cfg.concurrency === 1) {
      activeJob.currentEmail = null;
      resetSteps();
      if (cfg.count > 1) pushLog(`Tài khoản ${index}/${cfg.count}`, "divider", { tag: "DIV" });
    }
    emit("job_progress", activeJob);

    try {
      const record = await runManagedAccount({
        index,
        proxy: cfg.proxy,
        cookiesDir,
        saveCookies: cfg.saveCookies,
        mailClient,
        createHttpClient,
        runAccountFn,
        inviteCode: cfg.inviteCode,
        activateOwnInvite: cfg.activateOwnInvite,
        region: cfg.region,
        signal: controller.signal,
        log: (msg, meta) => pushLog(msg, meta?.level || "info", { tag: meta?.tag, worker }),
        onProgress: cfg.concurrency > 1 ? undefined : updateStepProgress,
      });
      accountStore.append(record);
      activeJob.succeeded += 1;
      if (cfg.proxy) trackIp(getProxyInfo?.()?.query, "ok");
      const doneParts = [
        `Hoàn tất tài khoản ${record.email}`,
        record.ownInvite?.code ? `Mã giới thiệu ${record.ownInvite.code}` : "",
      ].filter(Boolean);
      pushLog(doneParts.join(" · "), "success", { tag: "DONE", worker });
      emit("account_done", { record, job: activeJob, accounts: accountStore.list() });
    } catch (error) {
      activeJob.failed += 1;
      let readableErr = humanizeRunError(error);
      const isIpBlock = error?.museErrorType === "registrationBlocked" || error?.museErrorType === "checkpointRequired";
      if (isIpBlock && cfg.proxy && typeof refreshProxyInfo === "function" && !controller?.signal?.aborted) {
        const ipInfo = await refreshProxyInfo(cfg.proxy, { signal: controller?.signal, timeoutMs: 6000 }).catch(() => null);
        const stats = trackIp(ipInfo?.query, "fail");
        readableErr = formatBlockedError(error, ipInfo, stats);
      }
      if (cfg.concurrency === 1) {
        const runningStep = activeJob.steps.find((s) => s.state === "running");
        if (runningStep) {
          runningStep.state = "error";
          runningStep.detail = readableErr;
        }
      }
      const prefix = cfg.count > 1 ? `Tài khoản #${index} · ` : "";
      pushLog(`${prefix}${readableErr}`, "error", { tag: "FAIL", worker });
      emit("account_fail", { error: readableErr, job: activeJob });
    }
  }

  async function start(params) {
    if (activeJob.running) return false;
    const cfg = normalizeRunParams(params, defaultProxy);

    const startedMs = Date.now();
    controller = new AbortController();
    activeJob = {
      ...emptyJobState(),
      running: true,
      id: `job-${startedMs}`,
      total: cfg.count,
      concurrency: cfg.concurrency,
      startedAt: new Date(startedMs).toISOString(),
    };
    emit("job_started", activeJob);

    const proxyHost = formatProxyHost(cfg.proxy);
    const regionLabel = REGION_LABELS[cfg.region] || cfg.region;
    const startParts = [
      `Bắt đầu tạo ${cfg.count} tài khoản (${cfg.concurrency} luồng)`,
      `Khu vực ${regionLabel}`,
      cfg.inviteCode ? `Mã giới thiệu ${cfg.inviteCode}` : "",
      proxyHost ? `Mạng ${proxyHost}` : "Kết nối trực tiếp",
    ].filter(Boolean);
    pushLog(startParts.join(" · "), "info", { tag: "SYS" });

    if (cfg.proxy && typeof refreshProxyInfo === "function") {
      refreshProxyInfo(cfg.proxy, { signal: controller.signal, timeoutMs: 6000 }).catch(() => {});
    }

    runConcurrentBatch({
      count: cfg.count,
      concurrency: cfg.concurrency,
      signal: controller.signal,
      runOne: (index) => executeAccountTask(index, cfg),
    })
      .catch((err) => pushLog(`Lỗi tiến trình: ${err.message}`, "error", { tag: "FAIL" }))
      .finally(() => {
        activeJob.running = false;
        activeJob.finishedAt = new Date().toISOString();
        controller = null;
        const durationSec = ((Date.now() - startedMs) / 1000).toFixed(1);
        const endLevel = activeJob.failed === 0 ? "success" : activeJob.succeeded > 0 ? "warn" : "error";
        pushLog(formatBatchSummary(activeJob, durationSec), endLevel, { tag: "SYS" });
        emit("job_done", { job: activeJob, accounts: accountStore.list() });
      });

    return true;
  }

  function stop() {
    if (!activeJob.running) return false;
    activeJob.stopRequested = true;
    controller?.abort();
    pushLog("Đang dừng các phiên xử lý theo yêu cầu", "warn", { tag: "STOP" });
    return true;
  }

  return { start, stop, getJob: () => activeJob };
}

function resolveStaticFile(uiRoot, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const target = resolve(uiRoot, relative);
  if (target !== uiRoot && !target.startsWith(`${uiRoot}${sep}`)) return null;
  const st = statSync(target, { throwIfNoEntry: false });
  return st?.isFile() ? target : null;
}

/** Creates the HTTP application handler and job runner for the Muse Web UI. */
export function createMuseApp({
  accountsFile = DEFAULT_MUSE_PATHS.accountsFile,
  cookiesDir = DEFAULT_MUSE_PATHS.cookiesDir,
  uiDir = DEFAULT_MUSE_PATHS.uiDir,
  defaultProxy = DEFAULT_MUSE_PATHS.defaultProxy,
  mailConfig = loadWorkerMailConfig(),
  createMailClient = createWorkerMailClient,
  createHttpClient = createMuseHttpClient,
  runAccountFn = runMuseAccount,
  redeemFn = redeemInviteCode,
  activateOwnInviteFn = activateOwnInviteCode,
  verifyFn = fetchAccountVerification,
  fetchImpl = fetch,
} = {}) {
  const uiRoot = resolve(uiDir);
  const clients = new Set();
  const accountStore = createAccountStore(accountsFile);
  const mailClient = createMailClient(mailConfig);
  let lastProxyInfo = null;

  function emit(event, data) {
    if (clients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      if (res.writableEnded || res.destroyed) {
        clients.delete(res);
        continue;
      }
      try { res.write(payload); } catch { clients.delete(res); }
    }
  }

  async function refreshProxyInfo(proxy, { signal, timeoutMs = 10_000 } = {}) {
    const maskedProxy = maskProxyUrl(proxy);
    const client = createHttpClient({ proxy });
    let info = null;
    try {
      if (typeof client?.checkProxyIp === "function") {
        info = await client.checkProxyIp({ signal, timeoutMs, retries: 1 });
      }
    } catch {} finally {
      client?.close?.();
    }
    lastProxyInfo = info
      ? { ...info, isProxy: info.proxy === true, checkedAt: new Date().toISOString(), proxy: maskedProxy }
      : { ok: false, proxy: maskedProxy, checkedAt: new Date().toISOString() };
    emit("proxy", lastProxyInfo);
    return info;
  }

  const runner = createJobRunner({
    accountStore,
    cookiesDir,
    defaultProxy,
    mailClient,
    createHttpClient,
    runAccountFn,
    refreshProxyInfo,
    getProxyInfo: () => lastProxyInfo,
    emit,
  });

  async function fetchDomainHealth(forceRefresh) {
    if (mailClient?.getDomainHealth) return mailClient.getDomainHealth(forceRefresh);
    if (mailClient?.getDomains) {
      const domains = await mailClient.getDomains(forceRefresh);
      return { total: domains.length, healthy: domains, dead: [] };
    }
    const headers = mailConfig.authToken ? { Authorization: `Bearer ${mailConfig.authToken}` } : {};
    const consoleRes = await fetchImpl(`${mailConfig.baseUrl}/api/console`, { headers, signal: AbortSignal.timeout(4000) });
    const data = consoleRes.ok ? await consoleRes.json() : null;
    const domains = Array.isArray(data?.domains) ? data.domains : [];
    return { total: domains.length, healthy: domains, dead: [] };
  }

  async function inspectWorkerMail(forceRefresh = false) {
    try {
      const [healthRes, domainHealth] = await Promise.all([
        fetchImpl(`${mailConfig.baseUrl}/health`, { signal: AbortSignal.timeout(3000) }),
        fetchDomainHealth(forceRefresh),
      ]);
      const healthy = domainHealth.healthy || [];
      return {
        ok: healthRes.ok && healthy.length > 0,
        url: mailConfig.baseUrl,
        domainCount: healthy.length,
        totalDomains: domainHealth.total,
        healthyDomains: healthy,
        deadDomains: domainHealth.dead || [],
      };
    } catch {
      return { ok: false, url: mailConfig.baseUrl, domainCount: 0, totalDomains: 0, healthyDomains: [], deadDomains: [] };
    }
  }

  async function withSavedAccount(email, proxy, res, action) {
    const account = accountStore.findByEmail(email);
    if (!account?.cookieJarPath || !existsSync(account.cookieJarPath)) {
      return sendJson(res, 404, { ok: false, error: "Không tìm thấy cookie phiên đã lưu cho tài khoản này." });
    }
    const httpClient = createHttpClient({ proxy, cookieJarPath: account.cookieJarPath });
    try {
      return await action(account, httpClient);
    } finally {
      httpClient.saveCookies?.();
      httpClient.close?.();
    }
  }

  function serveStatic(pathname, res) {
    const target = resolveStaticFile(uiRoot, pathname);
    if (!target) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME_TYPES[extname(target)] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(readFileSync(target));
  }

  const routes = {
    "GET /api/muse/events": (req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
      clients.add(res);
      res.write(`event: snapshot\ndata: ${JSON.stringify({ job: runner.getJob(), accounts: accountStore.list(), proxy: lastProxyInfo })}\n\n`);
      const keepalive = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(keepalive);
          clients.delete(res);
          return;
        }
        try { res.write(": keepalive\n\n"); } catch { clearInterval(keepalive); clients.delete(res); }
      }, 15_000);
      req.on("close", () => { clearInterval(keepalive); clients.delete(res); });
    },

    "GET /api/muse/status": async (_req, res, url) => {
      const accounts = accountStore.list();
      const forceRefresh = url.searchParams.get("refresh") === "1";
      return sendJson(res, 200, {
        ok: true,
        workerMail: await inspectWorkerMail(forceRefresh),
        proxy: { configured: defaultProxy, info: lastProxyInfo },
        job: runner.getJob(),
        summary: summarizeAccounts(accounts),
        stepsMeta: FLOW_STEPS,
      });
    },

    "POST /api/muse/check-proxy": async (req, res) => {
      const body = await readJsonBody(req).catch(() => ({}));
      const proxy = resolveRequestProxy(body.proxy, defaultProxy);
      const maskedProxy = maskProxyUrl(proxy);
      const info = await refreshProxyInfo(proxy, { timeoutMs: 10_000 });
      return sendJson(res, 200, { ok: Boolean(info), proxy: maskedProxy, info });
    },

    "GET /api/muse/accounts": (_req, res) => {
      const accounts = accountStore.list();
      return sendJson(res, 200, { ok: true, accounts, summary: summarizeAccounts(accounts) });
    },

    "GET /api/muse/accounts/export": (_req, res, url) => {
      const accounts = accountStore.list();
      const isCsv = url.searchParams.get("format") === "csv";
      res.writeHead(200, {
        "Content-Type": isCsv ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
        "Content-Disposition": `attachment; filename="muse-accounts.${isCsv ? "csv" : "jsonl"}"`,
      });
      res.end(isCsv ? accountsToCsv(accounts) : accounts.map((row) => JSON.stringify(row)).join("\n"));
    },

    "POST /api/muse/run": async (req, res) => {
      const body = await readJsonBody(req).catch(() => null);
      if (!body) return sendJson(res, 400, { ok: false, error: "JSON không hợp lệ." });
      try {
        if (!(await runner.start(body))) return sendJson(res, 409, { ok: false, error: "Đang có tiến trình chạy." });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
      return sendJson(res, 202, { ok: true, job: runner.getJob() });
    },

    "POST /api/muse/stop": (_req, res) => {
      return sendJson(res, 200, runner.stop() ? { ok: true, stopping: true } : { ok: true, running: false });
    },

    "POST /api/muse/accounts/redeem": async (req, res) => {
      const body = await readJsonBody(req).catch(() => null);
      const inviteCode = String(body?.inviteCode || "").trim();
      if (!body?.email || !inviteCode) return sendJson(res, 400, { ok: false, error: "Thiếu email hoặc inviteCode." });
      const proxy = resolveRequestProxy(body?.proxy, defaultProxy);

      return withSavedAccount(body.email, proxy, res, async (account, httpClient) => {
        const result = await redeemFn({ httpClient, inviteCode });
        const verification = result.status === 200 ? await verifyFn({ httpClient, skipHomePage: true }).catch(() => null) : null;
        const updated = accountStore.update(account.email, (prev) => ({
          ...prev,
          redeemResult: result,
          ...(verification ? { hasRedeemedInviteCode: verification.hasRedeemedInviteCode, activationStatus: verification.activationStatus ?? prev.activationStatus } : {}),
        }));
        emit("accounts_updated", { accounts: accountStore.list() });
        return sendJson(res, result.status === 200 ? 200 : 400, { ok: result.status === 200, result, account: updated });
      });
    },

    "POST /api/muse/accounts/activate-invite": async (req, res) => {
      const body = await readJsonBody(req).catch(() => null);
      if (!body?.email) return sendJson(res, 400, { ok: false, error: "Thiếu email." });
      const proxy = resolveRequestProxy(body?.proxy, defaultProxy);

      return withSavedAccount(body.email, proxy, res, async (account, httpClient) => {
        const result = await activateOwnInviteFn({ httpClient });
        const updated = result.ownInvite ? accountStore.update(account.email, { ownInvite: result.ownInvite }) : account;
        emit("accounts_updated", { accounts: accountStore.list() });
        return sendJson(res, result.ownInvite ? 200 : 400, { ok: Boolean(result.ownInvite), result, account: updated });
      });
    },
  };

  async function handleRequest(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && (url.pathname === "/" || url.pathname.startsWith("/assets/"))) {
      return serveStatic(url.pathname === "/" ? "/" : url.pathname.slice("/assets/".length), res);
    }

    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return sendJson(res, 404, { ok: false, error: "Not Found" });
    try {
      return await handler(req, res, url);
    } catch (err) {
      if (err instanceof HttpError) return sendJson(res, err.status, { ok: false, error: err.message });
      throw err;
    }
  }

  return {
    handleRequest,
    getJob: runner.getJob,
    close: () => {
      runner.stop();
      for (const res of clients) { try { res.end(); } catch {} }
      clients.clear();
    },
  };
}

function parseServerArgs(argv) {
  let port = Number(process.env.MUSE_UI_PORT || 8788);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid port: ${argv[i]}`);
      }
      port = parsed;
    }
  }
  return { port };
}

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === resolve(process.argv[1]).toLowerCase();
if (isEntrypoint) {
  const { port } = parseServerArgs(process.argv.slice(2));
  const app = createMuseApp();
  const server = http.createServer((req, res) => {
    app.handleRequest(req, res).catch((err) => sendJson(res, 500, { ok: false, error: err.message }));
  });
  const shutdown = () => {
    app.close();
    server.close(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  server.listen(port, "127.0.0.1", () => console.log(`Muse Web UI listening on http://127.0.0.1:${port}`));
}
