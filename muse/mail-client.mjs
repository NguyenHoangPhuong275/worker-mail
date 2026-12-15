import dns from "node:dns/promises";
import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { generateAddress } from "../public/assets/address-generator.js";

const DEFAULT_ENV_PATH = fileURLToPath(new URL("../.env", import.meta.url));
const DEFAULT_MAIL_URL = "http://127.0.0.1:8787";

function createMxResolver() {
  const resolver = new dns.Resolver();
  resolver.setServers(["8.8.8.8", "1.1.1.1"]);
  return (domain) => resolver.resolveMx(domain);
}

/** Filters domains by DNS MX records; returns healthy list and dead entries with error codes. */
export async function checkDomainsMx(domains, { resolveMxImpl = createMxResolver(), concurrency = 12 } = {}) {
  const unique = [...new Set(domains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))];
  if (!resolveMxImpl || !unique.length) {
    return { healthy: unique, dead: [] };
  }
  const healthy = [];
  const dead = [];
  let cursor = 0;

  async function worker() {
    while (cursor < unique.length) {
      const domain = unique[cursor++];
      try {
        const mx = await resolveMxImpl(domain);
        if (Array.isArray(mx) && mx.length > 0) healthy.push(domain);
        else dead.push({ domain, reason: "EMPTY_MX" });
      } catch (err) {
        dead.push({ domain, reason: err?.code || err?.message || "DNS_ERROR" });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, () => worker()));
  return { healthy, dead };
}

/** Loads worker-mail connection settings from arguments, environment, or .env. */
export function loadWorkerMailConfig({ envPath = DEFAULT_ENV_PATH, mailUrl, authToken } = {}) {
  if (!process.env.API_AUTH_TOKEN && envPath && existsSync(envPath)) {
    loadEnvFile(envPath);
  }
  const baseUrl = String(mailUrl || process.env.WORKER_MAIL_URL || DEFAULT_MAIL_URL).replace(/\/+$/, "");
  const token = String(authToken ?? process.env.API_AUTH_TOKEN ?? "");
  return { baseUrl, authToken: token };
}

/** Extracts a 6-digit verification code from a worker-mail message payload. */
export function extractOtpFromMail(mail) {
  if (!mail) return null;
  if (mail.verification?.status === "detected" && mail.verification.code) {
    return { code: String(mail.verification.code), source: "worker-mail:verification" };
  }
  if (mail.otp) {
    return { code: String(mail.otp), source: "worker-mail:otp" };
  }
  const plain = (mail.text || "").trim()
    ? mail.text
    : (mail.html || "")
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/&nbsp;/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
  if (!plain) return null;
  const match =
    plain.match(/(?:認証コード|verification\s*code|confirmation\s*code|security\s*code|mã\s*xác\s*(?:nhận|thực)|code)\D{0,24}(\d{6})\b/i) ||
    plain.match(/\b(\d{6})\b/);
  return match ? { code: match[1], source: "html-fallback" } : null;
}

/** Creates an authenticated worker-mail client with cached healthy domains and WebSocket live OTP delivery. */
export function createWorkerMailClient({
  baseUrl = DEFAULT_MAIL_URL,
  authToken = "",
  fetchImpl = fetch,
  WebSocketImpl = WebSocket,
  resolveMxImpl = createMxResolver(),
  domainCacheTtlMs = 300_000,
} = {}) {
  const root = baseUrl.replace(/\/+$/, "");
  let cachedHealth = null;
  let cachedAt = 0;

  async function getJson(path, signal) {
    const headers = authToken ? { Authorization: `Bearer ${authToken}` } : {};
    const response = await fetchImpl(`${root}${path}`, { headers, signal });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: response.status, json, text };
  }

  async function getDomainHealth(forceRefresh = false) {
    if (!forceRefresh && cachedHealth && Date.now() - cachedAt < domainCacheTtlMs) {
      return cachedHealth;
    }
    const res = await getJson("/api/console");
    if (res.status !== 200 || !Array.isArray(res.json?.domains) || !res.json.domains.length) {
      throw new Error(`worker-mail /api/console failed (${res.status}): ${res.text.slice(0, 200)}`);
    }
    const rawDomains = res.json.domains;
    const { healthy, dead } = await checkDomainsMx(rawDomains, { resolveMxImpl });
    const active = healthy.length ? healthy : rawDomains;
    cachedHealth = { total: rawDomains.length, healthy: active, dead };
    cachedAt = Date.now();
    return cachedHealth;
  }

  async function getDomains(forceRefresh = false) {
    return (await getDomainHealth(forceRefresh)).healthy;
  }

  async function pickAddress(previous = "") {
    const domains = await getDomains();
    return generateAddress(domains, previous);
  }

  async function resolveMailOtp(mail, encodedEmail, signal) {
    const direct = extractOtpFromMail(mail);
    if (direct) return { otp: direct.code, source: direct.source, mail };
    if (mail?.partial && mail.id) {
      const full = await getJson(`/api/mail/message?to=${encodedEmail}&id=${encodeURIComponent(mail.id)}`, signal);
      const parsed = extractOtpFromMail(full.json?.data);
      if (parsed) return { otp: parsed.code, source: parsed.source, mail: full.json.data };
    }
    return null;
  }

  async function waitForOtp(email, {
    timeoutMs = 60_000,
    pollIntervalMs = 2500,
    signal,
  } = {}) {
    const encoded = encodeURIComponent(email);
    let settled = false;
    let ws = null;
    let pollTimer = null;
    let deadlineTimer = null;

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        settled = true;
        clearTimeout(deadlineTimer);
        clearTimeout(pollTimer);
        signal?.removeEventListener("abort", onAbort);
        if (ws) { try { ws.close(); } catch {} }
      };
      const done = (result) => {
        if (settled) return;
        cleanup();
        resolve(result);
      };
      const fail = (err) => {
        if (settled) return;
        cleanup();
        reject(err);
      };
      const onAbort = () => fail(new Error("OTP wait aborted"));
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });

      deadlineTimer = setTimeout(() => fail(new Error(`Timed out waiting for OTP email in worker-mail for ${email}`)), timeoutMs);

      async function inspectCandidate(mail) {
        if (!mail || settled) return;
        try {
          const hit = await resolveMailOtp(mail, encoded, signal);
          if (hit) done(hit);
        } catch {}
      }

      if (WebSocketImpl) {
        try {
          const wsUrl = new URL(`/api/mail/live?to=${encoded}`, root);
          wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
          const headers = authToken ? { Authorization: `Bearer ${authToken}` } : {};
          ws = new WebSocketImpl(wsUrl.toString(), { headers });
          ws.on("message", (bytes) => {
            if (settled) return;
            try {
              const packet = JSON.parse(bytes.toString());
              const candidate = packet.changed || packet.notification || packet.data;
              if (candidate) inspectCandidate(candidate);
            } catch {}
          });
          ws.on("error", () => {});
        } catch {}
      }

      async function pollLoop() {
        while (!settled) {
          try {
            const msgRes = await getJson(`/api/mail/messages?to=${encoded}`, signal);
            if (msgRes.status === 200 && msgRes.json?.data) {
              const hit = await resolveMailOtp(msgRes.json.data, encoded, signal);
              if (hit) return done(hit);
            }
          } catch {}
          if (settled) break;
          await new Promise((r) => {
            pollTimer = setTimeout(r, pollIntervalMs);
          });
        }
      }

      pollLoop();
    });
  }

  return { baseUrl: root, getDomains, getDomainHealth, pickAddress, waitForOtp };
}
