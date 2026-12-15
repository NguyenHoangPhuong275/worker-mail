import http from "node:http";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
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
import { accountsToCsv, appendAccount, readAccounts, updateAccount } from "./store.mjs";

const MUSE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_UI_DIR = join(MUSE_DIR, "ui");
const DEFAULT_ACCOUNTS_FILE = join(MUSE_DIR, "output", "accounts.jsonl");
const DEFAULT_COOKIES_DIR = join(MUSE_DIR, "output", "cookies");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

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

function summarizeAccounts(accounts) {
  let activated = 0;
  let redeemed = 0;
  let withOwnInvite = 0;
  for (const row of accounts) {
    if (row.activationStatus?.status?.hasCompletedActivation || row.vm?.id) activated += 1;
    if (row.hasRedeemedInviteCode || row.redeemResult?.status === 200) redeemed += 1;
    if (row.ownInvite?.code) withOwnInvite += 1;
  }
  return { total: accounts.length, activated, redeemed, withOwnInvite };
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

/** Manages batch execution, cancellation via AbortController, and SSE event broadcasting. */
function createJobRunner({
  accountsFile,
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

  async function start(params) {
    if (activeJob.running) return false;
    const count = Math.min(50, Math.max(1, Number(params.count) || 1));
    const concurrency = Math.min(5, Math.max(1, Number(params.concurrency) || 1));
    const inviteCode = String(params.inviteCode || "").trim();
    const activateOwnInvite = params.activateOwnInvite !== false;
    const proxy = params.proxy !== undefined ? String(params.proxy).trim() : defaultProxy;
    const region = String(params.region || "JP").trim().toUpperCase() || "JP";
    const saveCookies = params.saveCookies !== false;

    controller = new AbortController();
    activeJob = {
      ...emptyJobState(),
      running: true,
      id: `job-${Date.now()}`,
      total: count,
      concurrency,
      startedAt: new Date().toISOString(),
    };
    emit("job_started", activeJob);
    pushLog(`Bắt đầu chạy ${count} tài khoản (luồng=${concurrency}, proxy=${proxy || "direct"}, invite=${inviteCode || "không"})`);

    if (saveCookies) mkdirSync(cookiesDir, { recursive: true });

    const runWork = runConcurrentBatch({
      count,
      concurrency,
      signal: controller.signal,
      runOne: async (index) => {
        activeJob.currentIndex = Math.max(activeJob.currentIndex, index);
        if (concurrency === 1) {
          activeJob.currentEmail = null;
          resetSteps();
        }
        emit("job_progress", activeJob);

        const cookieJarPath = saveCookies
          ? join(cookiesDir, `account-${Date.now()}-${index}.txt`)
          : join(tmpdir(), `muse-ui-${process.pid}-${Date.now()}-${index}.txt`);
        const httpClient = createHttpClient({ proxy, cookieJarPath });

        try {
          const record = await runAccountFn({
            mailClient,
            httpClient,
            inviteCode,
            activateOwnInvite,
            region,
            signal: controller.signal,
            log: (msg) => pushLog(concurrency > 1 ? `[#${index}] ${msg}` : msg),
            onProgress: ({ stepId, state, detail }) => {
              if (concurrency > 1) return;
              if (stepId === "mail" && state === "done" && detail) activeJob.currentEmail = detail;
              const target = activeJob.steps.find((s) => s.id === stepId);
              if (target) {
                target.state = state;
                if (detail !== undefined) target.detail = detail;
              }
              emit("step", { currentIndex: activeJob.currentIndex, currentEmail: activeJob.currentEmail, steps: activeJob.steps });
            },
          });
          if (!saveCookies) record.cookieJarPath = null;
          appendAccount(accountsFile, record);
          activeJob.succeeded += 1;
          pushLog(`Hoàn tất ${record.email} (VM=${record.vm?.id || "-"}, mã riêng=${record.ownInvite?.code || "-"})`, "success");
          emit("account_done", { record, job: activeJob, accounts: readAccounts(accountsFile) });
        } catch (error) {
          activeJob.failed += 1;
          if (concurrency === 1) {
            const runningStep = activeJob.steps.find((s) => s.state === "running");
            if (runningStep) {
              runningStep.state = "error";
              runningStep.detail = error.message;
            }
          }
          pushLog(`Lỗi tài khoản ${index}: ${error.message}`, "error");
          emit("account_fail", { error: error.message, job: activeJob });
        } finally {
          if (!saveCookies) rmSync(cookieJarPath, { force: true });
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
        emit("job_done", { job: activeJob, accounts: readAccounts(accountsFile) });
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

/** Creates the HTTP application handler and job runner for the Muse Web UI. */
export function createMuseApp({
  accountsFile = DEFAULT_ACCOUNTS_FILE,
  cookiesDir = DEFAULT_COOKIES_DIR,
  uiDir = DEFAULT_UI_DIR,
  defaultProxy = process.env.MUSE_PROXY ?? "http://127.0.0.1:60000",
  mailConfig = loadWorkerMailConfig(),
  createMailClient = createWorkerMailClient,
  createHttpClient = createMuseHttpClient,
  runAccountFn = runMuseAccount,
  redeemFn = redeemInviteCode,
  activateOwnInviteFn = activateOwnInviteCode,
  verifyFn = fetchAccountVerification,
  fetchImpl = fetch,
} = {}) {
  const clients = new Set();
  let lastProxyInfo = null;

  function emit(event, data) {
    const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      try { res.write(line); } catch { clients.delete(res); }
    }
  }

  const mailClient = createMailClient(mailConfig);
  const runner = createJobRunner({
    accountsFile, cookiesDir, defaultProxy, mailClient, createHttpClient, runAccountFn, emit,
  });

  async function inspectWorkerMail() {
    try {
      const headers = mailConfig.authToken ? { Authorization: `Bearer ${mailConfig.authToken}` } : {};
      const [healthRes, domainHealth] = await Promise.all([
        fetchImpl(`${mailConfig.baseUrl}/health`, { signal: AbortSignal.timeout(3000) }),
        mailClient?.getDomainHealth
          ? mailClient.getDomainHealth()
          : mailClient?.getDomains
            ? mailClient.getDomains().then((d) => ({ total: d.length, healthy: d, dead: [] }))
            : fetchImpl(`${mailConfig.baseUrl}/api/console`, { headers, signal: AbortSignal.timeout(4000) })
                .then((r) => (r.ok ? r.json() : null))
                .then((j) => ({ total: j?.domains?.length || 0, healthy: j?.domains || [], dead: [] })),
      ]);
      return {
        ok: healthRes.ok && domainHealth.healthy.length > 0,
        url: mailConfig.baseUrl,
        domainCount: domainHealth.healthy.length,
        totalDomains: domainHealth.total,
        deadDomains: domainHealth.dead || [],
      };
    } catch {
      return { ok: false, url: mailConfig.baseUrl, domainCount: 0, totalDomains: 0, deadDomains: [] };
    }
  }

  async function withSavedAccount(email, proxy, res, action) {
    const normalized = String(email || "").trim().toLowerCase();
    const account = readAccounts(accountsFile).find((row) => row.email?.toLowerCase() === normalized);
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
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const target = resolve(uiDir, relative);
    if (!target.startsWith(resolve(uiDir)) || !existsSync(target)) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME_TYPES[extname(target)] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(readFileSync(target));
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && (url.pathname === "/" || url.pathname.startsWith("/assets/"))) {
      return serveStatic(url.pathname === "/" ? "/" : url.pathname.slice("/assets/".length), res);
    }

    if (req.method === "GET" && url.pathname === "/api/muse/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
      clients.add(res);
      res.write(`event: snapshot\ndata: ${JSON.stringify({ job: runner.getJob(), accounts: readAccounts(accountsFile), proxy: lastProxyInfo })}\n\n`);
      const keepalive = setInterval(() => {
        try { res.write(": keepalive\n\n"); } catch { clearInterval(keepalive); clients.delete(res); }
      }, 15_000);
      req.on("close", () => { clearInterval(keepalive); clients.delete(res); });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/muse/status") {
      const accounts = readAccounts(accountsFile);
      return sendJson(res, 200, {
        ok: true,
        workerMail: await inspectWorkerMail(),
        proxy: { configured: defaultProxy, info: lastProxyInfo },
        job: runner.getJob(),
        summary: summarizeAccounts(accounts),
        stepsMeta: FLOW_STEPS,
      });
    }

    if (req.method === "POST" && url.pathname === "/api/muse/check-proxy") {
      const body = await readJsonBody(req).catch(() => ({}));
      const proxy = body.proxy !== undefined ? String(body.proxy).trim() : defaultProxy;
      const client = createHttpClient({ proxy });
      let info = null;
      try { info = await client.checkProxyIp(); } catch {} finally { client.close?.(); }
      lastProxyInfo = info ? { ...info, checkedAt: new Date().toISOString(), proxy } : { ok: false, proxy, checkedAt: new Date().toISOString() };
      emit("proxy", lastProxyInfo);
      return sendJson(res, 200, { ok: Boolean(info), proxy, info });
    }

    if (req.method === "GET" && url.pathname === "/api/muse/accounts") {
      const accounts = readAccounts(accountsFile);
      return sendJson(res, 200, { ok: true, accounts, summary: summarizeAccounts(accounts) });
    }

    if (req.method === "GET" && url.pathname === "/api/muse/accounts/export") {
      const accounts = readAccounts(accountsFile);
      const isCsv = url.searchParams.get("format") === "csv";
      res.writeHead(200, {
        "Content-Type": isCsv ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
        "Content-Disposition": `attachment; filename="muse-accounts.${isCsv ? "csv" : "jsonl"}"`,
      });
      res.end(isCsv ? accountsToCsv(accounts) : accounts.map((row) => JSON.stringify(row)).join("\n"));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/muse/run") {
      const body = await readJsonBody(req).catch(() => null);
      if (!body) return sendJson(res, 400, { ok: false, error: "JSON không hợp lệ." });
      if (!(await runner.start(body))) return sendJson(res, 409, { ok: false, error: "Đang có tiến trình chạy." });
      return sendJson(res, 202, { ok: true, job: runner.getJob() });
    }

    if (req.method === "POST" && url.pathname === "/api/muse/stop") {
      return sendJson(res, 200, runner.stop() ? { ok: true, stopping: true } : { ok: true, running: false });
    }

    if (req.method === "POST" && url.pathname === "/api/muse/accounts/redeem") {
      const body = await readJsonBody(req).catch(() => null);
      const inviteCode = String(body?.inviteCode || "").trim();
      const proxy = body?.proxy !== undefined ? String(body.proxy).trim() : defaultProxy;
      if (!body?.email || !inviteCode) return sendJson(res, 400, { ok: false, error: "Thiếu email hoặc inviteCode." });

      return withSavedAccount(body.email, proxy, res, async (account, httpClient) => {
        const result = await redeemFn({ httpClient, inviteCode });
        const verification = result.status === 200 ? await verifyFn({ httpClient, skipHomePage: true }).catch(() => null) : null;
        const updated = updateAccount(accountsFile, account.email, (prev) => ({
          ...prev,
          redeemResult: result,
          ...(verification ? { hasRedeemedInviteCode: verification.hasRedeemedInviteCode, activationStatus: verification.activationStatus ?? prev.activationStatus } : {}),
        }));
        emit("accounts_updated", { accounts: readAccounts(accountsFile) });
        return sendJson(res, result.status === 200 ? 200 : 400, { ok: result.status === 200, result, account: updated });
      });
    }

    if (req.method === "POST" && url.pathname === "/api/muse/accounts/activate-invite") {
      const body = await readJsonBody(req).catch(() => null);
      const proxy = body?.proxy !== undefined ? String(body.proxy).trim() : defaultProxy;
      if (!body?.email) return sendJson(res, 400, { ok: false, error: "Thiếu email." });

      return withSavedAccount(body.email, proxy, res, async (account, httpClient) => {
        const result = await activateOwnInviteFn({ httpClient });
        const updated = result.ownInvite ? updateAccount(accountsFile, account.email, { ownInvite: result.ownInvite }) : account;
        emit("accounts_updated", { accounts: readAccounts(accountsFile) });
        return sendJson(res, result.ownInvite ? 200 : 400, { ok: Boolean(result.ownInvite), result, account: updated });
      });
    }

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
    if (argv[i] === "--port" && argv[i + 1]) port = Number(argv[++i]);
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
  server.listen(port, "127.0.0.1", () => console.log(`Muse Web UI listening on http://127.0.0.1:${port}`));
}
