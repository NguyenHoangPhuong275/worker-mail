import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { extractOtpFromMail, createWorkerMailClient } from "../muse/mail-client.mjs";
import { parseCurlOutput } from "../muse/http-client.mjs";
import { extractAccessStatus, runMuseAccount } from "../muse/muse-flow.mjs";
import { parseCliArgs } from "../muse/cli.mjs";
import { accountsToCsv, appendAccount, readAccounts, updateAccount } from "../muse/store.mjs";
import { createMuseApp } from "../muse/server.mjs";

test("extractOtpFromMail prioritizes worker-mail verification and supports Japanese HTML fallback", () => {
  assert.deepEqual(
    extractOtpFromMail({ verification: { status: "detected", code: "399709" }, otp: "399709" }),
    { code: "399709", source: "worker-mail:verification" },
  );
  assert.deepEqual(
    extractOtpFromMail({
      otp: null,
      text: "",
      html: "<div>以下の認証コードを入力してください。<br/><span>認証コード</span> <strong>828471</strong></div>",
    }),
    { code: "828471", source: "html-fallback" },
  );
  assert.equal(extractOtpFromMail({ text: "Welcome without digits", html: "" }), null);
});

test("parseCurlOutput separates HTTP code and JSON body", () => {
  const parsed = parseCurlOutput('{"ok":true}\n__HTTP_CODE__:201');
  assert.equal(parsed.status, 201);
  assert.deepEqual(parsed.json, { ok: true });

  const plain = parseCurlOutput("Not Found\n__HTTP_CODE__:404");
  assert.equal(plain.status, 404);
  assert.equal(plain.json, null);
  assert.equal(plain.text, "Not Found");
});

test("extractAccessStatus parses Next.js Flight payload in either field order", () => {
  const escaped = '\\"resolvedDestination\\":\\"main_app\\",\\"status\\":{\\"isGeoGated\\":false,\\"hasHatchAccess\\":true}';
  assert.deepEqual(extractAccessStatus(escaped), {
    resolvedDestination: "main_app",
    status: { isGeoGated: false, hasHatchAccess: true },
  });

  const reversed = '{"status":{"isGeoGated":true,"waitlistAvailable":true},"resolvedDestination":"waitlist"}';
  assert.deepEqual(extractAccessStatus(reversed), {
    resolvedDestination: "waitlist",
    status: { isGeoGated: true, waitlistAvailable: true },
  });
});

test("parseCliArgs parses muse CLI options and validates flags", () => {
  const opts = parseCliArgs(["--count", "2", "--invite-code", "65ORSA", "--direct", "--no-own-invite", "--no-save-cookies"]);
  assert.equal(opts.count, 2);
  assert.equal(opts.inviteCode, "65ORSA");
  assert.equal(opts.proxy, "");
  assert.equal(opts.activateOwnInvite, false);
  assert.equal(opts.saveCookies, false);

  const positional = parseCliArgs(["65ORSA"]);
  assert.equal(positional.inviteCode, "65ORSA");

  assert.throws(() => parseCliArgs(["--unknown"]), /Unknown argument/);
  assert.throws(() => parseCliArgs(["--invite-code"]), /Missing value/);
});

test("createWorkerMailClient reads domains and waits for OTP", async () => {
  const client = createWorkerMailClient({
    baseUrl: "http://127.0.0.1:8787",
    authToken: "secret-token",
    fetchImpl: async (url, init) => {
      assert.equal(init.headers.Authorization, "Bearer secret-token");
      if (url.endsWith("/api/console")) {
        return new Response(JSON.stringify({ ok: true, domains: ["example.test"] }), { status: 200 });
      }
      if (url.includes("/api/mail/otp")) {
        return new Response(JSON.stringify({ ok: true, otp: "123456", receivedAt: 1000, verification: { status: "detected", code: "123456" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, data: { id: "m1", subject: "Confirm", receivedAt: 1000 } }), { status: 200 });
    },
  });

  const addr = await client.pickAddress();
  assert.match(addr, /^[a-z]+\d{6}@example\.test$/);
  const otp = await client.waitForOtp(addr, { sleepImpl: async () => {} });
  assert.equal(otp.otp, "123456");
});

test("runMuseAccount executes complete registration, VM provisioning, invite redeem, and own invite activation", async () => {
  const calls = [];
  const mailClient = {
    pickAddress: async () => "lumika123456@example.test",
    getMessages: async () => ({ status: 200, json: { messages: [] } }),
    waitForOtp: async () => ({ otp: "654321", source: "worker-mail:/api/mail/otp", mail: { id: "m1" } }),
  };
  const httpClient = {
    cookieJarPath: "cookies.txt",
    request: async (method, url, opts) => {
      calls.push(`${method} ${url}`);
      if (url.endsWith("/api/consent/status")) return { status: 200, json: { datr: "d1" }, text: "{}" };
      if (url.endsWith("/api/auth/native/restart")) return { status: 201, json: { csrf_token: "csrf1", flow_state: "started" }, text: "{}" };
      if (url.endsWith("/api/auth/native/send-otp")) return { status: 201, json: { registration_state: "otp_sent" }, text: "{}" };
      if (url.endsWith("/api/auth/native/confirm-otp")) {
        assert.equal(opts.body.otp_code, "654321");
        return { status: 200, json: { registration_state: "completion_required", tos: { content_version: "tos_v1" } }, text: "{}" };
      }
      if (url.endsWith("/api/auth/native/register-completion")) return { status: 200, json: { auth_meta_session: { frl_account_id: "999" } }, text: "{}" };
      if (url.endsWith("/api/auth/save-account")) return { status: 200, json: { saved: true }, text: "{}" };
      if (url.endsWith("/access/disclosure")) return { status: 200, json: null, text: "<html>disclosure</html>" };
      if (url.endsWith("/api/hatch/accept-tos")) return { status: 200, json: { success: true }, text: "{}" };
      if (url.endsWith("/api/hatch/stateful-sharing")) return { status: 200, json: { enabled: false }, text: "{}" };
      if (url.endsWith("/?activation_view=setup")) return { status: 200, json: null, text: "<html>setup</html>" };
      if (url.includes("/api/session")) return { status: 200, json: { status: "assigned", vm_id: "vm-1", endpoint_url: "wss://vm-1/" }, text: "{}" };
      if (url.endsWith("/api/hatch/vm/wake")) return { status: 200, json: { status: "wake_requested" }, text: "{}" };
      if (url.endsWith("/api/hatch/token")) return { status: 200, json: { token: "t", notary_token: "nt" }, text: "{}" };
      if (url.endsWith("/api/hatch/invite-code/redeem")) {
        assert.equal(opts.body.code, "65ORSA");
        return { status: 200, json: { success: true, redemptionStatus: "redeemed", waitlistStatus: "admitted" }, text: "{}" };
      }
      if (method === "POST" && url.endsWith("/api/hatch/invite")) {
        return { status: 200, json: { code: "OWN123", invite_link: "https://muse.ai/join", max_uses: 30, use_count: 0 }, text: "{}" };
      }
      if (url.endsWith("/api/auth/check")) return { status: 200, json: { outcome: "validated", viewer_id: "v1" }, text: "{}" };
      if (url === "https://muse.ai/") {
        return { status: 200, json: null, text: '\\"resolvedDestination\\":\\"main_app\\",\\"status\\":{\\"isGeoGated\\":false,\\"hasCompletedActivation\\":true}' };
      }
      if (method === "GET" && url.endsWith("/api/hatch/invite")) return { status: 200, json: { has_redeemed_invite_code: true }, text: "{}" };
      throw new Error("Unexpected call " + method + " " + url);
    },
  };

  const result = await runMuseAccount({ mailClient, httpClient, inviteCode: "65ORSA", sleepImpl: async () => {} });
  assert.equal(result.email, "lumika123456@example.test");
  assert.equal(result.frlAccountId, "999");
  assert.equal(result.vm.id, "vm-1");
  assert.equal(result.redeemResult.status, 200);
  assert.equal(result.ownInvite.code, "OWN123");
  assert.equal(result.hasRedeemedInviteCode, true);
  assert.ok(calls.indexOf("GET https://muse.ai/?activation_view=setup") < calls.indexOf("POST https://muse.ai/api/hatch/invite-code/redeem"));
});

test("runMuseAccount stops early with clear error when proxy is geo-gated", async () => {
  const mailClient = {
    pickAddress: async () => "lumika123456@example.test",
    getMessages: async () => ({ status: 200, json: { messages: [] } }),
    waitForOtp: async () => ({ otp: "654321", source: "worker-mail:/api/mail/otp", mail: {} }),
  };
  const httpClient = {
    request: async (_m, url) => {
      if (url.endsWith("/api/consent/status")) return { status: 200, json: {}, text: "{}" };
      if (url.endsWith("/api/auth/native/restart")) return { status: 201, json: { csrf_token: "c", flow_state: "started" }, text: "{}" };
      if (url.endsWith("/api/auth/native/send-otp")) return { status: 201, json: {}, text: "{}" };
      if (url.endsWith("/api/auth/native/confirm-otp")) return { status: 200, json: {}, text: "{}" };
      if (url.endsWith("/api/auth/native/register-completion")) return { status: 200, json: { auth_meta_session: {} }, text: "{}" };
      if (url.endsWith("/api/auth/save-account")) return { status: 200, json: {}, text: "{}" };
      if (url.endsWith("/access/disclosure")) return { status: 307, json: null, text: "" };
      if (url.endsWith("/access")) return { status: 200, json: null, text: '\\"resolvedDestination\\":\\"waitlist\\",\\"status\\":{\\"isGeoGated\\":true}' };
      throw new Error("Unexpected " + url);
    },
  };
  await assert.rejects(() => runMuseAccount({ mailClient, httpClient, sleepImpl: async () => {} }), /geo-gate/i);
});

test("store reads, appends, updates accounts newest-first and exports CSV", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-store-"));
  const file = join(dir, "accounts.jsonl");
  try {
    appendAccount(file, { email: "a@test", otp: "111111", ownInvite: null });
    appendAccount(file, { email: "b@test", otp: "222222", ownInvite: { code: "CODEB" } });
    assert.deepEqual(readAccounts(file).map((r) => r.email), ["b@test", "a@test"]);

    const updated = updateAccount(file, "a@test", { ownInvite: { code: "CODEA" } });
    assert.equal(updated.ownInvite.code, "CODEA");
    assert.equal(readAccounts(file)[1].ownInvite.code, "CODEA");

    const csv = accountsToCsv(readAccounts(file));
    assert.match(csv, /email,otp,frlAccountId/);
    assert.match(csv, /"b@test","222222"/);
    assert.match(csv, /"CODEA"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function invokeApp(app, method, url, body) {
  const req = body !== undefined ? Readable.from([JSON.stringify(body)]) : Readable.from([]);
  req.method = method;
  req.url = url;
  req.headers = {};
  let statusCode = 200;
  let headers = {};
  const chunks = [];
  let resolveEnd;
  const ended = new Promise((r) => { resolveEnd = r; });
  const res = {
    writeHead(code, hdrs) { statusCode = code; headers = hdrs || {}; },
    write(chunk) { chunks.push(Buffer.from(chunk)); },
    end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); resolveEnd(); },
  };
  await app.handleRequest(req, res);
  await ended;
  const text = Buffer.concat(chunks).toString("utf8");
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: statusCode, headers, text, json };
}

test("createMuseApp serves UI, status, batch run, and per-account invite actions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-ui-"));
  const accountsFile = join(dir, "accounts.jsonl");
  const cookiesDir = join(dir, "cookies");
  const savedJar = join(dir, "saved.txt");
  writeFileSync(savedJar, "#Netscape", "utf8");
  appendAccount(accountsFile, {
    email: "saved@test",
    otp: "399709",
    frlAccountId: "146",
    vm: { id: "vm-0" },
    hasRedeemedInviteCode: false,
    ownInvite: null,
    cookieJarPath: savedJar,
  });

  const app = createMuseApp({
    accountsFile,
    cookiesDir,
    mailConfig: { baseUrl: "http://127.0.0.1:8787", authToken: "" },
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, domains: ["a.test", "b.test"] }), { status: 200 });
    },
    createMailClient: () => ({}),
    createHttpClient: () => ({
      checkProxyIp: async () => ({ query: "175.133.142.182", countryCode: "JP", isp: "KDDI" }),
    }),
    runAccountFn: async ({ onProgress }) => {
      onProgress({ stepId: "mail", state: "done", detail: "new@test" });
      return { email: "new@test", otp: "123456", vm: { id: "vm-1" }, ownInvite: { code: "NEW123" }, hasRedeemedInviteCode: true };
    },
    redeemFn: async ({ inviteCode }) => ({ code: inviteCode, status: 200, body: { success: true } }),
    activateOwnInviteFn: async () => ({ status: 200, ownInvite: { code: "OWN999", inviteLink: "https://muse.ai/join", maxUses: 30, useCount: 0 } }),
    verifyFn: async () => ({ viewerId: "v1", authOutcome: "validated", hasRedeemedInviteCode: true, activationStatus: { resolvedDestination: "main_app", status: { hasCompletedActivation: true } } }),
  });

  try {
    const htmlRes = await invokeApp(app, "GET", "/");
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.text, /Muse × Worker Mail/);

    const statusRes = await invokeApp(app, "GET", "/api/muse/status");
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.workerMail.domainCount, 2);
    assert.equal(statusRes.json.summary.total, 1);

    const proxyRes = await invokeApp(app, "POST", "/api/muse/check-proxy", { proxy: "http://127.0.0.1:60000" });
    assert.equal(proxyRes.json.ok, true);
    assert.equal(proxyRes.json.info.countryCode, "JP");

    const redeemRes = await invokeApp(app, "POST", "/api/muse/accounts/redeem", { email: "saved@test", inviteCode: "65ORSA" });
    assert.equal(redeemRes.status, 200);
    assert.equal(redeemRes.json.account.hasRedeemedInviteCode, true);

    const ownRes = await invokeApp(app, "POST", "/api/muse/accounts/activate-invite", { email: "saved@test" });
    assert.equal(ownRes.status, 200);
    assert.equal(ownRes.json.account.ownInvite.code, "OWN999");

    const runRes = await invokeApp(app, "POST", "/api/muse/run", { count: 1, inviteCode: "65ORSA" });
    assert.equal(runRes.status, 202);
    for (let i = 0; i < 40 && app.getJob().running; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(app.getJob().succeeded, 1);

    const csvRes = await invokeApp(app, "GET", "/api/muse/accounts/export?format=csv");
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.text, /new@test/);
    assert.match(csvRes.text, /OWN999/);
  } finally {
    app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
