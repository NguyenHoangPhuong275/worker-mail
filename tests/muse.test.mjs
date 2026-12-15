import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { CookieJar } from "../muse/cookie-jar.mjs";
import { checkDomainsMx, extractOtpFromMail, createWorkerMailClient } from "../muse/mail-client.mjs";
import { createMuseHttpClient, maskProxyUrl, normalizeProxyUrl, validateProxyUrl } from "../muse/http-client.mjs";
import { createMuseHttpError, extractAccessStatus, formatMuseHttpError, runConcurrentBatch, runMuseAccount } from "../muse/muse-flow.mjs";
import { parseCliArgs } from "../muse/cli.mjs";
import { runManagedAccount } from "../muse/runner.mjs";
import { accountsToCsv, appendAccount, createAccountStore, readAccounts, summarizeAccounts, updateAccount } from "../muse/store.mjs";
import { createMuseApp } from "../muse/server.mjs";

test("CookieJar handles Set-Cookie, Max-Age=0, __Host- prefix, expired pruning, and Netscape roundtrip", () => {
  const jar = new CookieJar();
  jar.applySetCookies("https://muse.ai/api/auth", [
    "datr=abc123; Max-Age=3600; Path=/; Domain=.muse.ai; HttpOnly; Secure",
    "__Host-hatch_one_tap=secret1; Path=/; Secure; HttpOnly",
    "temp=old; Path=/",
    "stale=bye; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
  ]);
  assert.match(jar.headerFor("https://muse.ai/api/hatch/invite"), /datr=abc123/);
  assert.match(jar.headerFor("https://muse.ai/api/hatch/invite"), /__Host-hatch_one_tap=secret1/);
  assert.doesNotMatch(jar.toNetscape(), /stale/);

  jar.applySetCookies("https://muse.ai/api/auth", ["temp=; Max-Age=0; Path=/"]);
  assert.doesNotMatch(jar.headerFor("https://muse.ai/api/auth"), /temp=/);

  // RFC 6265: host-only Max-Age=0 clear must not wipe domain-scoped .muse.ai cookie with same name
  jar.applySetCookies("https://muse.ai/api/auth/native/register-completion", [
    "hatch_sess=live-token; Max-Age=2592000; Path=/; Domain=.muse.ai; Secure; HttpOnly",
    "hatch_sess=; Max-Age=0; Path=/",
  ]);
  assert.match(jar.headerFor("https://muse.ai/api/hatch/accept-tos"), /hatch_sess=live-token/);

  const restored = CookieJar.fromNetscape(jar.toNetscape());
  assert.match(restored.headerFor("https://muse.ai/api/hatch/invite"), /datr=abc123/);
  assert.match(restored.headerFor("https://muse.ai/api/hatch/invite"), /__Host-hatch_one_tap=secret1/);
  assert.match(restored.headerFor("https://muse.ai/api/hatch/invite"), /hatch_sess=live-token/);
});

test("extractOtpFromMail prioritizes worker-mail verification and supports 6-8 digit HTML fallback", () => {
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
  assert.deepEqual(
    extractOtpFromMail({
      otp: null,
      text: "",
      html: "<p>Your security code is&nbsp;<b>44560072</b> &amp; expires soon.</p>",
    }),
    { code: "44560072", source: "html-fallback" },
  );
  assert.equal(extractOtpFromMail({ text: "Welcome without digits", html: "" }), null);
});

test("normalizeProxyUrl, validateProxyUrl, and maskProxyUrl handle formats, validation, and redaction", () => {
  assert.equal(
    normalizeProxyUrl("103.85.246.43:8716:qhkx6:owuru"),
    "http://qhkx6:owuru@103.85.246.43:8716",
  );
  assert.equal(
    normalizeProxyUrl("103.85.246.43:8716:user:p@ss:123"),
    "http://user:p%40ss%3A123@103.85.246.43:8716",
  );
  assert.equal(normalizeProxyUrl("127.0.0.1:60000"), "http://127.0.0.1:60000");
  assert.equal(normalizeProxyUrl("http://127.0.0.1:60000"), "http://127.0.0.1:60000");
  assert.equal(normalizeProxyUrl(""), "");

  assert.equal(maskProxyUrl("103.85.246.43:8716:qhkx6:owuru"), "http://103.85.246.43:8716");
  assert.equal(maskProxyUrl("http://127.0.0.1:60000"), "http://127.0.0.1:60000");
  assert.throws(() => validateProxyUrl("not-a-proxy"), /không hợp lệ/i);
  assert.throws(() => validateProxyUrl("ftp://1.2.3.4:21"), /http:\/\/ hoặc https:\/\//i);
});

test("createMuseHttpClient persists cookies across calls, retries 502 on request and checkProxyIp, and saves jar atomically", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-http-"));
  const jarPath = join(dir, "cookies.txt");
  let attempts = 0;
  let proxyAttempts = 0;
  const seenCookies = [];

  const client = createMuseHttpClient({
    proxy: "",
    cookieJarPath: jarPath,
    sleepImpl: async () => {},
    transportImpl: async (_m, url, headers) => {
      if (url.startsWith("http://ip-api.com/json")) {
        proxyAttempts += 1;
        if (proxyAttempts === 1) return { status: 502, headers: {}, text: "Bad Gateway" };
        return { status: 200, headers: {}, text: '{"query":"1.2.3.4","countryCode":"JP","isp":"NTT","hosting":false}' };
      }
      seenCookies.push(headers.Cookie || "");
      attempts += 1;
      if (url.endsWith("/first") && attempts === 1) return { status: 502, headers: {}, text: "Bad Gateway" };
      if (url.endsWith("/first")) return { status: 200, headers: { "set-cookie": ["hatch_sess=s1; Path=/; Domain=.muse.ai; Secure; HttpOnly"] }, text: '{"ok":true}' };
      return { status: 200, headers: {}, text: '{"step":2}' };
    },
  });

  try {
    const r1 = await client.request("GET", "https://muse.ai/first");
    assert.equal(r1.status, 200);
    assert.equal(attempts, 2);
    const r2 = await client.request("GET", "https://muse.ai/second");
    assert.equal(r2.status, 200);
    assert.match(seenCookies[2], /hatch_sess=s1/);

    const ipInfo = await client.checkProxyIp();
    assert.equal(proxyAttempts, 2);
    assert.equal(ipInfo?.query, "1.2.3.4");
    assert.equal(ipInfo?.hosting, false);

    client.saveCookies();
    assert.equal(existsSync(jarPath), true);
    assert.match(readFileSync(jarPath, "utf8"), /hatch_sess\ts1/);
    assert.deepEqual(readdirSync(dir), ["cookies.txt"]);
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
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

test("formatMuseHttpError produces concise business Vietnamese errors without raw JSON or HTTP jargon", () => {
  const blocked = formatMuseHttpError("Hoàn tất đăng ký", {
    status: 403,
    json: { type: "registrationBlocked", title: "Registration Blocked", detail: "エラーが発生しました" },
    text: '{"type":"registrationBlocked"}',
  });
  assert.match(blocked, /từ chối tạo tài khoản mới/i);
  assert.doesNotMatch(blocked, /\{|"|HTTP/i);

  const checkpoint = formatMuseHttpError("Xác nhận điều khoản", {
    status: 403,
    json: { type: "checkpointRequired", title: "Checkpoint required", detail: "This account must complete a security checkpoint on the web." },
    text: '{"type":"checkpointRequired"}',
  });
  assert.match(checkpoint, /xác minh bảo mật/i);
  assert.doesNotMatch(checkpoint, /\{|"|HTTP|Checkpoint/i);

  const structured = createMuseHttpError("Xác nhận điều khoản", {
    status: 403,
    json: { type: "checkpointRequired", checkpoint_url: "https://auth.meta.com/checkpoints/123" },
    text: "{}",
  });
  assert.equal(structured.httpStatus, 403);
  assert.equal(structured.museErrorType, "checkpointRequired");
  assert.equal(structured.checkpointUrl, "https://auth.meta.com/checkpoints/123");
});

test("parseCliArgs parses muse CLI options and rejects invalid integer flags", () => {
  const opts = parseCliArgs(["--count", "4", "--concurrency", "3", "--invite-code", "65ORSA", "--direct", "--no-own-invite", "--no-save-cookies"]);
  assert.equal(opts.count, 4);
  assert.equal(opts.concurrency, 3);
  assert.equal(opts.inviteCode, "65ORSA");
  assert.equal(opts.proxy, "");
  assert.equal(opts.activateOwnInvite, false);
  assert.equal(opts.saveCookies, false);

  assert.equal(parseCliArgs(["65ORSA"]).inviteCode, "65ORSA");
  assert.throws(() => parseCliArgs(["--unknown"]), /Unknown argument/);
  assert.throws(() => parseCliArgs(["--invite-code"]), /Missing value/);
  assert.throws(() => parseCliArgs(["--count", "abc"]), /Invalid integer/);
  assert.throws(() => parseCliArgs(["--concurrency", "1.5"]), /Invalid integer/);
  assert.throws(() => parseCliArgs(["--otp-timeout", "nope"]), /Invalid integer/);
});

test("createWorkerMailClient coalesces concurrent MX checks, deduplicates partial fetches, and filters excluded IDs", async () => {
  let consoleCalls = 0;
  let fullMessageCalls = 0;
  let socketInstance = null;

  class FakeSocket extends EventEmitter {
    constructor(url, opts) {
      super();
      this.url = url;
      this.opts = opts;
      socketInstance = this;
      queueMicrotask(() => {
        this.emit("message", Buffer.from(JSON.stringify({
          type: "mailbox",
          changed: { id: "m-old", otp: "111111" },
        })));
        this.emit("message", Buffer.from(JSON.stringify({
          type: "mailbox",
          changed: { id: "m1", otp: null, partial: true },
        })));
      });
    }
    close() {}
  }

  const client = createWorkerMailClient({
    baseUrl: "http://127.0.0.1:8787",
    authToken: "secret-token",
    WebSocketImpl: FakeSocket,
    resolveMxImpl: async (domain) => {
      if (domain === "dead.tokyo") throw Object.assign(new Error("queryMx ESERVFAIL"), { code: "ESERVFAIL" });
      return [{ exchange: "route1.mx.cloudflare.net", priority: 10 }];
    },
    fetchImpl: async (url, init) => {
      assert.equal(init.headers.Authorization, "Bearer secret-token");
      if (url.endsWith("/api/console")) {
        consoleCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return new Response(JSON.stringify({ ok: true, domains: ["dead.tokyo", "example.test"] }), { status: 200 });
      }
      if (url.includes("/api/mail/message?")) {
        fullMessageCalls += 1;
        return new Response(JSON.stringify({ ok: true, data: { id: "m1", text: "認証コード 828471" } }), { status: 200 });
      }
      return new Response(JSON.stringify({
        ok: true,
        messages: [
          { id: "m-old", otp: "111111" },
          { id: "m1", otp: null, partial: true },
        ],
      }), { status: 200 });
    },
  });

  // Concurrent domain health checks should share one /api/console + MX sweep
  const [h1, h2] = await Promise.all([client.getDomainHealth(), client.getDomainHealth()]);
  assert.equal(consoleCalls, 1);
  assert.deepEqual(h1.healthy, ["example.test"]);
  assert.deepEqual(h2.dead, [{ domain: "dead.tokyo", reason: "ESERVFAIL" }]);

  const a1 = await client.pickAddress();
  const a2 = await client.pickAddress(a1);
  assert.equal(consoleCalls, 1);
  assert.match(a2, /@example\.test$/);

  const otp = await client.waitForOtp(a2, { pollIntervalMs: 5000, excludeIds: ["m-old"] });
  assert.equal(otp.otp, "828471");
  assert.equal(fullMessageCalls, 1);
  assert.match(socketInstance.url, /^ws:\/\/127\.0\.0\.1:8787\/api\/mail\/live\?to=/);
});

test("waitForOtp extracts HTML fallback from /api/mail/messages data and bodyless summary items without partial flag", async () => {
  const fullCalls = [];
  const client = createWorkerMailClient({
    baseUrl: "http://127.0.0.1:8787",
    authToken: "t",
    WebSocketImpl: null,
    resolveMxImpl: null,
    fetchImpl: async (url) => {
      if (url.includes("/api/mail/messages?")) {
        return new Response(JSON.stringify({
          ok: true,
          messages: [
            { id: "m-latest", otp: null, verification: { status: "none", code: null }, preview: "" },
            { id: "m-older", otp: null, verification: { status: "none", code: null }, preview: "" },
          ],
          data: {
            id: "m-latest",
            text: "",
            html: "<div>認証コード <strong>420900</strong></div>",
            otp: null,
            verification: { status: "none", code: null },
          },
        }), { status: 200 });
      }
      if (url.includes("/api/mail/message?")) {
        fullCalls.push(url);
        return new Response(JSON.stringify({
          ok: true,
          data: { id: "m-older", text: "", html: "<div>認証コード <strong>112233</strong></div>" },
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    },
  });

  // Primary latest message should use data.html directly without extra message fetch
  const hit1 = await client.waitForOtp("mirasa@hominhquan71.tokyo", { pollIntervalMs: 50 });
  assert.equal(hit1.otp, "420900");
  assert.equal(hit1.source, "html-fallback");
  assert.equal(fullCalls.length, 0);

  // Excluded latest message should fetch bodyless summary item m-older even without partial: true
  const hit2 = await client.waitForOtp("mirasa@hominhquan71.tokyo", { pollIntervalMs: 50, excludeIds: ["m-latest"] });
  assert.equal(hit2.otp, "112233");
  assert.equal(fullCalls.length, 1);
});

test("waitForOtp filters numeric receivedAt via minReceivedAt and retries message fetch after transient 502", async () => {
  let msgFetchAttempts = 0;
  const client = createWorkerMailClient({
    baseUrl: "http://127.0.0.1:8787",
    authToken: "t",
    WebSocketImpl: null,
    resolveMxImpl: null,
    fetchImpl: async (url) => {
      if (url.includes("/api/mail/messages?")) {
        return new Response(JSON.stringify({
          ok: true,
          messages: [
            { id: "m-new", otp: null, receivedAt: 2000 },
            { id: "m-old", otp: "111111", receivedAt: 1000 },
          ],
        }), { status: 200 });
      }
      if (url.includes("/api/mail/message?")) {
        msgFetchAttempts += 1;
        if (msgFetchAttempts === 1) return new Response("Bad Gateway", { status: 502 });
        return new Response(JSON.stringify({ ok: true, data: { id: "m-new", html: "<p>code 778899</p>" } }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    },
  });

  const hit = await client.waitForOtp("user@example.test", { pollIntervalMs: 15, minReceivedAt: 1500 });
  assert.equal(hit.otp, "778899");
  assert.equal(msgFetchAttempts, 2);
});

test("checkDomainsMx isolates healthy Cloudflare domains in deterministic input order", async () => {
  const res = await checkDomainsMx(["cybersafe.tokyo", "b.online", "a.online", "vywife71.tokyo"], {
    resolveMxImpl: async (d) => {
      if (d === "b.online") await new Promise((r) => setTimeout(r, 15));
      if (d.endsWith(".tokyo")) throw Object.assign(new Error("ESERVFAIL"), { code: "ESERVFAIL" });
      return [{ exchange: "route1.mx.cloudflare.net" }];
    },
  });
  assert.deepEqual(res.healthy, ["b.online", "a.online"]);
  assert.deepEqual(res.dead.map((d) => d.domain), ["cybersafe.tokyo", "vywife71.tokyo"]);
});

test("runMuseAccount skips redundant SSR pages on happy path and completes full flow", async () => {
  const calls = [];
  let saved = false;
  let closed = false;
  const mailClient = {
    pickAddress: async () => "lumika123456@example.test",
    waitForOtp: async () => ({ otp: "654321", source: "worker-mail:verification", mail: { id: "m1" } }),
  };
  const httpClient = {
    cookieJarPath: "cookies.txt",
    saveCookies: () => { saved = true; },
    close: () => { closed = true; },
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
  assert.equal(saved, true);
  assert.equal(closed, true);
  assert.equal(calls.includes("GET https://muse.ai/access/disclosure"), false);
  assert.equal(calls.includes("GET https://muse.ai/"), false);
  assert.ok(calls.indexOf("GET https://muse.ai/?activation_view=setup") < calls.indexOf("POST https://muse.ai/api/hatch/invite-code/redeem"));
});

test("runMuseAccount stops early with clear error when accept-tos hits geo-gate 403", async () => {
  const mailClient = {
    pickAddress: async () => "lumika123456@example.test",
    waitForOtp: async () => ({ otp: "654321", source: "worker-mail:/api/mail/otp", mail: {} }),
  };
  let saved = false;
  let closed = false;
  const httpClient = {
    saveCookies: () => { saved = true; },
    close: () => { closed = true; },
    request: async (_m, url) => {
      if (url.endsWith("/api/consent/status")) return { status: 200, json: {}, text: "{}" };
      if (url.endsWith("/api/auth/native/restart")) return { status: 201, json: { csrf_token: "c", flow_state: "started" }, text: "{}" };
      if (url.endsWith("/api/auth/native/send-otp")) return { status: 201, json: {}, text: "{}" };
      if (url.endsWith("/api/auth/native/confirm-otp")) return { status: 200, json: {}, text: "{}" };
      if (url.endsWith("/api/auth/native/register-completion")) return { status: 200, json: { auth_meta_session: {} }, text: "{}" };
      if (url.endsWith("/api/auth/save-account")) return { status: 200, json: {}, text: "{}" };
      if (url.endsWith("/api/hatch/accept-tos")) return { status: 403, json: { error: "Forbidden" }, text: '{"error":"Forbidden"}' };
      if (url.endsWith("/access")) return { status: 200, json: null, text: '\\"resolvedDestination\\":\\"waitlist\\",\\"status\\":{\\"isGeoGated\\":true}' };
      throw new Error("Unexpected " + url);
    },
  };
  await assert.rejects(() => runMuseAccount({ mailClient, httpClient, sleepImpl: async () => {} }), /geo-gate/i);
  assert.equal(saved, false);
  assert.equal(closed, true);
});

test("runManagedAccount keeps cookies in memory when saveCookies is false and closes client on error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-runner-"));
  const cookiesDir = join(dir, "cookies");
  let seenJarPath = "unset";
  let closedCount = 0;

  try {
    const rec = await runManagedAccount({
      index: 1,
      cookiesDir,
      saveCookies: false,
      createHttpClient: ({ cookieJarPath }) => {
        seenJarPath = cookieJarPath;
        return { cookieJarPath, close: () => { closedCount += 1; } };
      },
      runAccountFn: async ({ httpClient }) => ({ email: "mem@test", cookieJarPath: httpClient.cookieJarPath }),
    });
    assert.equal(seenJarPath, null);
    assert.equal(rec.cookieJarPath, null);
    assert.equal(existsSync(cookiesDir), false);
    assert.equal(closedCount, 1);

    await assert.rejects(
      () => runManagedAccount({
        index: 2,
        cookiesDir,
        saveCookies: true,
        createHttpClient: ({ cookieJarPath }) => {
          seenJarPath = cookieJarPath;
          return { cookieJarPath, close: () => { closedCount += 1; } };
        },
        runAccountFn: async ({ httpClient }) => {
          writeFileSync(httpClient.cookieJarPath, "#stale", "utf8");
          throw new Error("boom");
        },
      }),
      /boom/,
    );
    assert.match(seenJarPath, /account-\d+-2\.txt$/);
    assert.equal(existsSync(seenJarPath), false);
    assert.equal(closedCount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runConcurrentBatch limits worker concurrency and stops when aborted", async () => {
  const controller = new AbortController();
  let inFlight = 0;
  let maxInFlight = 0;
  const completed = [];

  await runConcurrentBatch({
    count: 6,
    concurrency: 2,
    signal: controller.signal,
    runOne: async (index) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      completed.push(index);
      inFlight -= 1;
      if (completed.length >= 2) controller.abort();
    },
  });

  assert.equal(maxInFlight, 2);
  assert.ok(completed.length < 6);
});

test("store reads, appends, atomically updates accounts newest-first, caches coherently, and exports CSV", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-store-"));
  const file = join(dir, "accounts.jsonl");
  try {
    const store = createAccountStore(file);
    assert.deepEqual(store.list(), []);

    store.append({ email: "a@test", otp: "111111", ownInvite: null, vm: { id: "v1" } });
    store.append({ email: "b@test", otp: "222222", ownInvite: { code: "CODEB" }, hasRedeemedInviteCode: true });
    assert.deepEqual(store.list().map((r) => r.email), ["b@test", "a@test"]);

    const updated = store.update("a@test", { ownInvite: { code: "CODEA" } });
    assert.equal(updated.ownInvite.code, "CODEA");
    assert.equal(store.findByEmail("A@TEST")?.ownInvite?.code, "CODEA");
    assert.equal(readAccounts(file)[1].ownInvite.code, "CODEA");
    assert.deepEqual(readdirSync(dir), ["accounts.jsonl"]);

    // External append is picked up cleanly by stat validation
    appendAccount(file, { email: "c@test", otp: "333333", ownInvite: null });
    assert.equal(store.list()[0].email, "c@test");
    assert.deepEqual(summarizeAccounts(store.list()), { total: 3, activated: 1, redeemed: 1, withOwnInvite: 2 });

    const csv = accountsToCsv(store.list());
    assert.match(csv, /email,otp,frlAccountId/);
    assert.match(csv, /"b@test","222222"/);
    assert.match(csv, /"CODEA"/);

    // Standalone updateAccount still works cleanly
    const standalone = updateAccount(file, "c@test", (prev) => ({ ...prev, otp: "999999" }));
    assert.equal(standalone.otp, "999999");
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

test("createMuseApp serves UI modules safely, status/refresh, batch run with concurrency, stop, and per-account invite actions", async () => {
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

  let domainHealthCalls = [];
  const app = createMuseApp({
    accountsFile,
    cookiesDir,
    mailConfig: { baseUrl: "http://127.0.0.1:8787", authToken: "" },
    fetchImpl: async (url) => {
      if (url.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, domains: ["a.test", "b.test"] }), { status: 200 });
    },
    createMailClient: () => ({
      getDomainHealth: async (forceRefresh) => {
        domainHealthCalls.push(forceRefresh);
        return { total: 3, healthy: ["a.test", "b.test"], dead: [{ domain: "dead.test", reason: "ESERVFAIL" }] };
      },
    }),
    createHttpClient: () => ({
      checkProxyIp: async () => ({ query: "175.133.142.182", countryCode: "JP", isp: "KDDI" }),
      saveCookies: () => {},
      close: () => {},
    }),
    runAccountFn: async ({ onProgress, log }) => {
      onProgress?.({ stepId: "mail", state: "done", detail: "new@test" });
      for (let i = 0; i < 30; i++) log?.(`[MAIL] Dòng log thử ${i}`, { tag: "MAIL", level: "info" });
      return { email: "new@test", otp: "123456", vm: { id: "vm-1" }, ownInvite: { code: "NEW123" }, hasRedeemedInviteCode: true };
    },
    redeemFn: async ({ inviteCode }) => ({ code: inviteCode, status: 200, body: { success: true } }),
    activateOwnInviteFn: async () => ({ status: 200, ownInvite: { code: "OWN999", inviteLink: "https://muse.ai/join", maxUses: 30, useCount: 0 } }),
    verifyFn: async () => ({ viewerId: "v1", authOutcome: "validated", hasRedeemedInviteCode: true, activationStatus: { resolvedDestination: "main_app", status: { hasCompletedActivation: true } } }),
  });

  try {
    const htmlRes = await invokeApp(app, "GET", "/");
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.text, /Buff Token Muse/);

    for (const asset of ["/assets/app.css", "/assets/app.js", "/assets/dom.js", "/assets/effects.js", "/assets/views.js"]) {
      const assetRes = await invokeApp(app, "GET", asset);
      assert.equal(assetRes.status, 200, `Expected 200 for ${asset}`);
    }
    assert.equal((await invokeApp(app, "GET", "/assets/")).status, 404);
    assert.equal((await invokeApp(app, "GET", "/assets/../server.mjs")).status, 404);

    const statusRes = await invokeApp(app, "GET", "/api/muse/status");
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.workerMail.domainCount, 2);
    assert.deepEqual(statusRes.json.workerMail.healthyDomains, ["a.test", "b.test"]);
    assert.equal(statusRes.json.summary.total, 1);

    await invokeApp(app, "GET", "/api/muse/status?refresh=1");
    assert.deepEqual(domainHealthCalls, [false, true]);

    const badProxyRes = await invokeApp(app, "POST", "/api/muse/check-proxy", { proxy: "not-a-proxy" });
    assert.equal(badProxyRes.status, 400);

    const proxyRes = await invokeApp(app, "POST", "/api/muse/check-proxy", { proxy: "103.85.246.43:8716:secretu:secretp" });
    assert.equal(proxyRes.json.ok, true);
    assert.equal(proxyRes.json.proxy, "http://103.85.246.43:8716");
    assert.equal(proxyRes.json.info.countryCode, "JP");

    const badRunRes = await invokeApp(app, "POST", "/api/muse/run", { count: 1, proxy: "invalid-proxy" });
    assert.equal(badRunRes.status, 400);

    const redeemRes = await invokeApp(app, "POST", "/api/muse/accounts/redeem", { email: "saved@test", inviteCode: "65ORSA" });
    assert.equal(redeemRes.status, 200);
    assert.equal(redeemRes.json.account.hasRedeemedInviteCode, true);

    const ownRes = await invokeApp(app, "POST", "/api/muse/accounts/activate-invite", { email: "saved@test" });
    assert.equal(ownRes.status, 200);
    assert.equal(ownRes.json.account.ownInvite.code, "OWN999");

    const runRes = await invokeApp(app, "POST", "/api/muse/run", { count: 2, concurrency: 2, inviteCode: "65ORSA", proxy: "103.85.246.43:8716:secretu:secretp" });
    assert.equal(runRes.status, 202);
    for (let i = 0; i < 50 && app.getJob().running; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(app.getJob().succeeded, 2);
    assert.ok(app.getJob().logs.length <= 50, `Expected <= 50 logs, got ${app.getJob().logs.length}`);
    assert.ok(app.getJob().logs.every((entry) => Boolean(entry.tag)));
    assert.equal(app.getJob().logs.some((entry) => entry.text.includes("secretp")), false);

    const csvRes = await invokeApp(app, "GET", "/api/muse/accounts/export?format=csv");
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.text, /new@test/);
    assert.match(csvRes.text, /OWN999/);
  } finally {
    app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createMuseApp enriches Meta 403 block errors with live proxy IP and datacenter status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-block-"));
  const accountsFile = join(dir, "accounts.jsonl");
  const cookiesDir = join(dir, "cookies");

  const app = createMuseApp({
    accountsFile,
    cookiesDir,
    mailConfig: { baseUrl: "http://127.0.0.1:8787", authToken: "" },
    createMailClient: () => ({ getDomainHealth: async () => ({ total: 1, healthy: ["a.test"], dead: [] }) }),
    createHttpClient: () => ({
      checkProxyIp: async () => ({ query: "37.19.205.204", countryCode: "JP", isp: "Datacamp Limited", hosting: true }),
      close: () => {},
    }),
    runAccountFn: async () => {
      throw createMuseHttpError("Hoàn tất đăng ký", { status: 403, json: { type: "registrationBlocked" }, text: "{}" });
    },
  });

  try {
    const res = await invokeApp(app, "POST", "/api/muse/run", { count: 1, proxy: "http://127.0.0.1:60000" });
    assert.equal(res.status, 202);
    for (let i = 0; i < 50 && app.getJob().running; i++) await new Promise((r) => setTimeout(r, 10));
    const failLog = app.getJob().logs.find((entry) => entry.tag === "FAIL");
    assert.ok(failLog, "Expected FAIL log entry");
    assert.match(failLog.text, /IP 37\.19\.205\.204/);
    assert.match(failLog.text, /Datacamp Limited · trung tâm dữ liệu/);
    assert.match(failLog.text, /IP dân cư sạch/);
  } finally {
    app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
