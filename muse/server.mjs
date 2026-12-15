import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkerMailClient, loadWorkerMailConfig } from "./mail-client.mjs";
import { createMuseHttpClient } from "./http-client.mjs";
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

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
});

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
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
    proxy: params.proxy !== undefined ? String(params.proxy).trim() : defaultProxy,
    region: String(params.region || "JP").trim().toUpperCase() || "JP",
    saveCookies: params.saveCookies !== false,
  };
}

/** Manages batch execution, cancellation via AbortController, and SSE event broadcasting. */
function createJobRunner({
  accountStore,
  cookiesDir,
  defaultProxy,
  mailClient,
  createHttpClient,
  runAccountFn,
  emit,
}) {
  let activeJob = emptyJobState();
  let controller = null;

  function pushLog(text, level = "info") {
    const entry = { ts: new Date().toISOString(), level, text };
    activeJob.logs.push(entry);
    if (activeJob.logs.length > 200) activeJob.logs.shift();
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

  async function start(params) {
    if (activeJob.running) return false;
    const cfg = normalizeRunParams(params, defaultProxy);

    controller = new AbortController();
    activeJob = {
      ...emptyJobState(),
      running: true,
      id: `job-${Date.now()}`,
      total: cfg.count,
      concurrency: cfg.concurrency,
      startedAt: new Date().toISOString(),
    };
    emit("job_started", activeJob);
    pushLog(`Bắt đầu chạy ${cfg.count} tài khoản (luồng=${cfg.concurrency}, proxy=${cfg.proxy || "direct"}, invite=${cfg.inviteCode || "không"})`);

    const runWork = runConcurrentBatch({
      count: cfg.count,
      concurrency: cfg.concurrency,
      signal: controller.signal,
      runOne: async (index) => {
        activeJob.currentIndex = Math.max(activeJob.currentIndex, index);
        if (cfg.concurrency === 1) {
          activeJob.currentEmail = null;
          resetSteps();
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
            log: (msg) => pushLog(cfg.concurrency > 1 ? `[#${index}] ${msg}` : msg),
            onProgress: cfg.concurrency > 1 ? undefined : updateStepProgress,
          });
          accountStore.append(record);
          activeJob.succeeded += 1;
          pushLog(`Hoàn tất ${record.email} (VM=${record.vm?.id || "-"}, mã riêng=${record.ownInvite?.code || "-"})`, "success");
          emit("account_done", { record, job: activeJob, accounts: accountStore.list() });
        } catch (error) {
          activeJob.failed += 1;
          if (cfg.concurrency === 1) {
            const runningStep = activeJob.steps.find((s) => s.state === "running");
            if (runningStep) {
              runningStep.state = "error";
              runningStep.detail = error.message;
            }
          }
          pushLog(`Lỗi tài khoản ${index}: ${error.message}`, "error");
          emit("account_fail", { error: error.message, job: activeJob });
        }
      },
    });

    runWork
      .catch((err) => pushLog(`Lỗi job: ${err.message}`, "error"))
      .finally(() => {
        activeJob.running = false;
        activeJob.finishedAt = new Date().toISOString();
        controller = null;
        pushLog(`Kết thúc batch: ${activeJob.succeeded}/${activeJob.total} thành công, ${activeJob.failed} lỗi.`);
        emit("job_done", { job: activeJob, accounts: accountStore.list() });
      });

    return true;
  }

  function stop() {
    if (!activeJob.running) return false;
    activeJob.stopRequested = true;
    controller?.abort();
    pushLog("Đã hủy các luồng đang chạy.", "warn");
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

  const runner = createJobRunner({
    accountStore, cookiesDir, defaultProxy, mailClient, createHttpClient, runAccountFn, emit,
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
      const proxy = body.proxy !== undefined ? String(body.proxy).trim() : defaultProxy;
      const client = createHttpClient({ proxy });
      let info = null;
      try { info = await client.checkProxyIp(); } catch {} finally { client.close?.(); }
      lastProxyInfo = info ? { ...info, checkedAt: new Date().toISOString(), proxy } : { ok: false, proxy, checkedAt: new Date().toISOString() };
      emit("proxy", lastProxyInfo);
      return sendJson(res, 200, { ok: Boolean(info), proxy, info });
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
      if (!(await runner.start(body))) return sendJson(res, 409, { ok: false, error: "Đang có tiến trình chạy." });
      return sendJson(res, 202, { ok: true, job: runner.getJob() });
    },

    "POST /api/muse/stop": (_req, res) => {
      return sendJson(res, 200, runner.stop() ? { ok: true, stopping: true } : { ok: true, running: false });
    },

    "POST /api/muse/accounts/redeem": async (req, res) => {
      const body = await readJsonBody(req).catch(() => null);
      const inviteCode = String(body?.inviteCode || "").trim();
      const proxy = body?.proxy !== undefined ? String(body.proxy).trim() : defaultProxy;
      if (!body?.email || !inviteCode) return sendJson(res, 400, { ok: false, error: "Thiếu email hoặc inviteCode." });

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
      const proxy = body?.proxy !== undefined ? String(body.proxy).trim() : defaultProxy;
      if (!body?.email) return sendJson(res, 400, { ok: false, error: "Thiếu email." });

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
    if (handler) return handler(req, res, url);
    return sendJson(res, 404, { ok: false, error: "Not Found" });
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
