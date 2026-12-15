import http from "node:http";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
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
  let activeJob = {
    running: false,
    stopRequested: false,
    id: null,
    total: 0,
    currentIndex: 0,
    succeeded: 0,
    failed: 0,
    currentEmail: null,
    steps: FLOW_STEPS.map((s) => ({ ...s, state: "pending", detail: "" })),
    logs: [],
    startedAt: null,
    finishedAt: null,
  };

  function emit(event, data) {
    const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      try { res.write(line); } catch { clients.delete(res); }
    }
  }

  function pushLog(text, level = "info") {
    const entry = { ts: new Date().toISOString(), level, text };
    activeJob.logs.push(entry);
    if (activeJob.logs.length > 200) activeJob.logs.shift();
    emit("log", entry);
  }

  function resetSteps() {
    activeJob.steps = FLOW_STEPS.map((s) => ({ ...s, state: "pending", detail: "" }));
  }

  async function inspectWorkerMail() {
    try {
      const healthRes = await fetchImpl(`${mailConfig.baseUrl}/health`, { signal: AbortSignal.timeout(3000) });
      const headers = mailConfig.authToken ? { Authorization: `Bearer ${mailConfig.authToken}` } : {};
      const consoleRes = await fetchImpl(`${mailConfig.baseUrl}/api/console`, { headers, signal: AbortSignal.timeout(4000) });
      const consoleJson = consoleRes.ok ? await consoleRes.json() : null;
      return {
        ok: healthRes.ok && Boolean(consoleJson?.ok),
        url: mailConfig.baseUrl,
        domainCount: Array.isArray(consoleJson?.domains) ? consoleJson.domains.length : 0,
      };
    } catch {
      return { ok: false, url: mailConfig.baseUrl, domainCount: 0 };
    }
  }

  async function runBatchJob(params) {
    const count = Math.min(50, Math.max(1, Number(params.count) || 1));
    const inviteCode = String(params.inviteCode || "").trim();
    const activateOwnInvite = params.activateOwnInvite !== false;
    const proxy = params.proxy !== undefined ? String(params.proxy).trim() : defaultProxy;
    const region = String(params.region || "JP").trim().toUpperCase() || "JP";
    const saveCookies = params.saveCookies !== false;

    activeJob = {
      running: true,
      stopRequested: false,
      id: `job-${Date.now()}`,
      total: count,
      currentIndex: 0,
      succeeded: 0,
      failed: 0,
      currentEmail: null,
      steps: FLOW_STEPS.map((s) => ({ ...s, state: "pending", detail: "" })),
      logs: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    emit("job_started", activeJob);
    pushLog(`Bắt đầu chạy ${count} tài khoản (proxy=${proxy || "direct"}, invite=${inviteCode || "không"})`);

    const mailClient = createMailClient(mailConfig);
    if (saveCookies) mkdirSync(cookiesDir, { recursive: true });

    for (let i = 0; i < count; i++) {
      if (activeJob.stopRequested) {
        pushLog("Đã dừng theo yêu cầu người dùng.", "warn");
        break;
      }
      activeJob.currentIndex = i + 1;
      activeJob.currentEmail = null;
      resetSteps();
      emit("job_progress", activeJob);

      const cookieJarPath = saveCookies
        ? join(cookiesDir, `account-${Date.now()}-${i + 1}.txt`)
        : join(tmpdir(), `muse-ui-${process.pid}-${Date.now()}-${i + 1}.txt`);
      const httpClient = createHttpClient({ proxy, cookieJarPath });

      try {
        const record = await runAccountFn({
          mailClient,
          httpClient,
          inviteCode,
          activateOwnInvite,
          region,
          log: (msg) => pushLog(msg),
          onProgress: ({ stepId, state, detail }) => {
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
        const runningStep = activeJob.steps.find((s) => s.state === "running");
        if (runningStep) {
          runningStep.state = "error";
          runningStep.detail = error.message;
        }
        pushLog(`Lỗi tài khoản ${i + 1}: ${error.message}`, "error");
        emit("account_fail", { error: error.message, job: activeJob });
      }
    }

    activeJob.running = false;
    activeJob.finishedAt = new Date().toISOString();
    pushLog(`Kết thúc batch: ${activeJob.succeeded}/${activeJob.total} thành công, ${activeJob.failed} lỗi.`);
    emit("job_done", { job: activeJob, accounts: readAccounts(accountsFile) });
  }

  function serveStatic(pathname, res) {
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const target = resolve(uiDir, relative);
    if (!target.startsWith(resolve(uiDir)) || !existsSync(target)) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const mime = MIME_TYPES[extname(target)] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" });
    res.end(readFileSync(target));
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && (url.pathname === "/" || url.pathname.startsWith("/assets/"))) {
      return serveStatic(url.pathname === "/" ? "/" : url.pathname.slice("/assets/".length), res);
    }

    if (req.method === "GET" && url.pathname === "/api/muse/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      clients.add(res);
      const accounts = readAccounts(accountsFile);
      res.write(`event: snapshot\ndata: ${JSON.stringify({ job: activeJob, accounts, proxy: lastProxyInfo })}\n\n`);
      const keepalive = setInterval(() => {
        try { res.write(": keepalive\n\n"); } catch { clearInterval(keepalive); clients.delete(res); }
      }, 15000);
      req.on("close", () => {
        clearInterval(keepalive);
        clients.delete(res);
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/muse/status") {
      const accounts = readAccounts(accountsFile);
      const workerMail = await inspectWorkerMail();
      return sendJson(res, 200, {
        ok: true,
        workerMail,
        proxy: { configured: defaultProxy, info: lastProxyInfo },
        job: activeJob,
        summary: summarizeAccounts(accounts),
        stepsMeta: FLOW_STEPS,
      });
    }

    if (req.method === "POST" && url.pathname === "/api/muse/check-proxy") {
      const body = await readJsonBody(req).catch(() => ({}));
      const proxy = body.proxy !== undefined ? String(body.proxy).trim() : defaultProxy;
      const client = createHttpClient({ proxy });
      let info = null;
      try { info = await client.checkProxyIp(); } catch {}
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
      const format = url.searchParams.get("format") === "csv" ? "csv" : "jsonl";
      if (format === "csv") {
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="muse-accounts.csv"',
        });
        res.end(accountsToCsv(accounts));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Content-Disposition": 'attachment; filename="muse-accounts.jsonl"',
      });
      res.end(accounts.map((row) => JSON.stringify(row)).join("\n"));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/muse/run") {
      if (activeJob.running) return sendJson(res, 409, { ok: false, error: "Đang có tiến trình chạy." });
      const body = await readJsonBody(req).catch(() => null);
      if (!body) return sendJson(res, 400, { ok: false, error: "JSON không hợp lệ." });
      runBatchJob(body).catch((err) => {
        activeJob.running = false;
        pushLog(`Lỗi job: ${err.message}`, "error");
        emit("job_done", { job: activeJob, accounts: readAccounts(accountsFile) });
      });
      return sendJson(res, 202, { ok: true, job: activeJob });
    }

    if (req.method === "POST" && url.pathname === "/api/muse/stop") {
      if (!activeJob.running) return sendJson(res, 200, { ok: true, running: false });
      activeJob.stopRequested = true;
      pushLog("Đã nhận lệnh dừng sau tài khoản hiện tại...", "warn");
      return sendJson(res, 200, { ok: true, stopping: true });
    }

    if (req.method === "POST" && url.pathname === "/api/muse/accounts/redeem") {
      const body = await readJsonBody(req).catch(() => null);
      const email = String(body?.email || "").trim().toLowerCase();
      const inviteCode = String(body?.inviteCode || "").trim();
      const proxy = body?.proxy !== undefined ? String(body.proxy).trim() : defaultProxy;
      if (!email || !inviteCode) return sendJson(res, 400, { ok: false, error: "Thiếu email hoặc inviteCode." });
      const account = readAccounts(accountsFile).find((row) => row.email?.toLowerCase() === email);
      if (!account?.cookieJarPath || !existsSync(account.cookieJarPath)) {
        return sendJson(res, 404, { ok: false, error: "Không tìm thấy cookie phiên đã lưu cho tài khoản này." });
      }
      const httpClient = createHttpClient({ proxy, cookieJarPath: account.cookieJarPath });
      const result = await redeemFn({ httpClient, inviteCode });
      let verification = null;
      if (result.status === 200) verification = await verifyFn({ httpClient }).catch(() => null);
      const updated = updateAccount(accountsFile, account.email, (prev) => ({
        ...prev,
        redeemResult: result,
        ...(verification ? {
          hasRedeemedInviteCode: verification.hasRedeemedInviteCode,
          activationStatus: verification.activationStatus ?? prev.activationStatus,
        } : {}),
      }));
      emit("accounts_updated", { accounts: readAccounts(accountsFile) });
      return sendJson(res, result.status === 200 ? 200 : 400, {
        ok: result.status === 200,
        result,
        account: updated,
      });
    }

    if (req.method === "POST" && url.pathname === "/api/muse/accounts/activate-invite") {
      const body = await readJsonBody(req).catch(() => null);
      const email = String(body?.email || "").trim().toLowerCase();
      const proxy = body?.proxy !== undefined ? String(body.proxy).trim() : defaultProxy;
      if (!email) return sendJson(res, 400, { ok: false, error: "Thiếu email." });
      const account = readAccounts(accountsFile).find((row) => row.email?.toLowerCase() === email);
      if (!account?.cookieJarPath || !existsSync(account.cookieJarPath)) {
        return sendJson(res, 404, { ok: false, error: "Không tìm thấy cookie phiên đã lưu cho tài khoản này." });
      }
      const httpClient = createHttpClient({ proxy, cookieJarPath: account.cookieJarPath });
      const result = await activateOwnInviteFn({ httpClient });
      const updated = result.ownInvite
        ? updateAccount(accountsFile, account.email, { ownInvite: result.ownInvite })
        : account;
      emit("accounts_updated", { accounts: readAccounts(accountsFile) });
      return sendJson(res, result.ownInvite ? 200 : 400, {
        ok: Boolean(result.ownInvite),
        result,
        account: updated,
      });
    }

    return sendJson(res, 404, { ok: false, error: "Not Found" });
  }

  function close() {
    for (const res of clients) {
      try { res.end(); } catch {}
    }
    clients.clear();
  }

  return { handleRequest, close, getJob: () => activeJob };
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
    app.handleRequest(req, res).catch((err) => {
      sendJson(res, 500, { ok: false, error: err.message });
    });
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`Muse Web UI listening on http://127.0.0.1:${port}`);
  });
}
