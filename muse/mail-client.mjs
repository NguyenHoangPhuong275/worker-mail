import dns from "node:dns/promises";
import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { generateAddress } from "../public/assets/address-generator.js";

const DEFAULT_ENV_PATH = fileURLToPath(new URL("../.env", import.meta.url));
const DEFAULT_MAIL_URL = "http://127.0.0.1:8787";

const OTP_CONTEXT_RE = /(?:認証コード|verification\s*code|confirmation\s*code|security\s*code|mã\s*xác\s*(?:nhận|thực)|code)\D{0,24}(\d{6,8})\b/i;
const OTP_BARE_RE = /\b(\d{6,8})\b/;

const HTML_ENTITIES = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function createMxResolver() {
  const resolver = new dns.Resolver({ timeout: 3000, tries: 2 });
  resolver.setServers(["8.8.8.8", "1.1.1.1"]);
  return (domain) => resolver.resolveMx(domain);
}

function htmlToPlainText(html) {
  return String(html || "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/&(nbsp|amp|lt|gt|quot|apos);/gi, (_, name) => HTML_ENTITIES[name.toLowerCase()] ?? " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Filters domains by DNS MX records in deterministic order; returns healthy list and dead entries with error codes. */
export async function checkDomainsMx(domains, { resolveMxImpl = createMxResolver(), concurrency = 12 } = {}) {
  const unique = [...new Set(domains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))];
  if (!resolveMxImpl || !unique.length) {
    return { healthy: unique, dead: [] };
  }

  const outcomes = new Array(unique.length);
  let cursor = 0;

  async function worker() {
    while (cursor < unique.length) {
      const idx = cursor++;
      const domain = unique[idx];
      try {
        const mx = await resolveMxImpl(domain);
        outcomes[idx] = Array.isArray(mx) && mx.length > 0
          ? { ok: true, domain }
          : { ok: false, domain, reason: "EMPTY_MX" };
      } catch (err) {
        outcomes[idx] = { ok: false, domain, reason: err?.code || err?.message || "DNS_ERROR" };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, () => worker()));

  const healthy = [];
  const dead = [];
  for (const item of outcomes) {
    if (item.ok) healthy.push(item.domain);
    else dead.push({ domain: item.domain, reason: item.reason });
  }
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

/** Extracts a 6-to-8-digit verification code from a worker-mail message payload. */
export function extractOtpFromMail(mail) {
  if (!mail) return null;
  if (mail.verification?.status === "detected" && mail.verification.code) {
    return { code: String(mail.verification.code), source: "worker-mail:verification" };
  }
  if (mail.otp) {
    return { code: String(mail.otp), source: "worker-mail:otp" };
  }
  const plain = (mail.text || "").trim() ? mail.text : htmlToPlainText(mail.html);
  if (!plain) return null;
  const match = plain.match(OTP_CONTEXT_RE) || plain.match(OTP_BARE_RE);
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
  const authHeaders = authToken ? { Authorization: `Bearer ${authToken}` } : {};
  let cachedHealth = null;
  let cachedAt = 0;
  let inFlightHealth = null;

  async function getJson(path, signal) {
    const response = await fetchImpl(`${root}${path}`, { headers: authHeaders, signal });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: response.status, json, text };
  }

  async function getDomainHealth(forceRefresh = false) {
    if (!forceRefresh && cachedHealth && Date.now() - cachedAt < domainCacheTtlMs) {
      return cachedHealth;
    }
    if (!forceRefresh && inFlightHealth) return inFlightHealth;

    const task = (async () => {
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
    })();

    inFlightHealth = task;
    try {
      return await task;
    } finally {
      if (inFlightHealth === task) inFlightHealth = null;
    }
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
    if (direct) return { ok: true, result: { otp: direct.code, source: direct.source, mail } };
    const missingBody = Boolean(mail?.partial) || (!mail?.text && !mail?.html);
    if (missingBody && mail?.id) {
      const full = await getJson(`/api/mail/message?to=${encodedEmail}&id=${encodeURIComponent(mail.id)}`, signal);
      if (full.status !== 200) return { ok: false, result: null };
      const parsed = extractOtpFromMail(full.json?.data);
      if (parsed) return { ok: true, result: { otp: parsed.code, source: parsed.source, mail: full.json.data } };
      return { ok: true, result: null };
    }
    return { ok: true, result: null };
  }

  async function waitForOtp(email, {
    timeoutMs = 60_000,
    pollIntervalMs = 2500,
    excludeIds,
    minReceivedAt = 0,
    signal,
  } = {}) {
    const encoded = encodeURIComponent(email);
    const excluded = excludeIds ? new Set(excludeIds) : null;
    const checkedIds = new Set();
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

      function isEligible(mail) {
        if (!mail) return false;
        if (mail.id && excluded?.has(mail.id)) return false;
        if (minReceivedAt && mail.receivedAt != null) {
          const ts = typeof mail.receivedAt === "number" ? mail.receivedAt : Date.parse(mail.receivedAt);
          if (Number.isFinite(ts) && ts < minReceivedAt) return false;
        }
        return true;
      }

      async function inspectCandidate(mail) {
        if (settled || !isEligible(mail)) return false;
        if (mail.id) {
          if (checkedIds.has(mail.id)) return false;
          checkedIds.add(mail.id);
        }
        try {
          const resolved = await resolveMailOtp(mail, encoded, signal);
          if (resolved.result) {
            done(resolved.result);
            return true;
          }
          if (!resolved.ok && mail.id) checkedIds.delete(mail.id);
        } catch {
          if (mail.id) checkedIds.delete(mail.id);
        }
        return false;
      }

      if (WebSocketImpl) {
        try {
          const wsUrl = new URL(`/api/mail/live?to=${encoded}`, root);
          wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
          ws = new WebSocketImpl(wsUrl.toString(), { headers: authHeaders });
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
            if (msgRes.status === 200) {
              const candidates = [];
              if (msgRes.json?.data) candidates.push(msgRes.json.data);
              if (Array.isArray(msgRes.json?.messages)) {
                const primaryId = msgRes.json?.data?.id;
                for (const item of msgRes.json.messages) {
                  if (!primaryId || item?.id !== primaryId) candidates.push(item);
                }
              }
              for (const candidate of candidates) {
                if (await inspectCandidate(candidate)) return;
              }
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
