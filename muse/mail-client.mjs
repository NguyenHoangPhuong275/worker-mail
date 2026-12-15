import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { generateAddress } from "../public/assets/address-generator.js";

const DEFAULT_ENV_PATH = fileURLToPath(new URL("../.env", import.meta.url));
const DEFAULT_MAIL_URL = "http://127.0.0.1:8787";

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

/** Creates an authenticated HTTP client for worker-mail endpoints. */
export function createWorkerMailClient({ baseUrl = DEFAULT_MAIL_URL, authToken = "", fetchImpl = fetch } = {}) {
  const root = baseUrl.replace(/\/+$/, "");

  async function getJson(path) {
    const headers = authToken ? { Authorization: `Bearer ${authToken}` } : {};
    const response = await fetchImpl(`${root}${path}`, { headers });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: response.status, json, text };
  }

  async function getDomains() {
    const res = await getJson("/api/console");
    if (res.status !== 200 || !Array.isArray(res.json?.domains) || !res.json.domains.length) {
      throw new Error(`worker-mail /api/console failed (${res.status}): ${res.text.slice(0, 200)}`);
    }
    return res.json.domains;
  }

  async function pickAddress(previous = "") {
    const domains = await getDomains();
    return generateAddress(domains, previous);
  }

  async function getMessages(email) {
    return getJson(`/api/mail/messages?to=${encodeURIComponent(email)}`);
  }

  async function waitForOtp(email, { timeoutMs = 60_000, pollIntervalMs = 2000, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    const deadline = Date.now() + timeoutMs;
    const encoded = encodeURIComponent(email);
    while (Date.now() < deadline) {
      const [otpRes, msgRes] = await Promise.all([
        getJson(`/api/mail/otp?to=${encoded}`),
        getJson(`/api/mail/messages?to=${encoded}`),
      ]);
      if (otpRes.status === 200 && otpRes.json?.otp) {
        return {
          otp: String(otpRes.json.otp),
          source: "worker-mail:/api/mail/otp",
          mail: msgRes.json?.data || { from: null, subject: null, receivedAt: otpRes.json.receivedAt, verification: otpRes.json.verification },
        };
      }
      const mail = msgRes.status === 200 ? msgRes.json?.data : null;
      const extracted = extractOtpFromMail(mail);
      if (extracted) {
        return { otp: extracted.code, source: extracted.source, mail };
      }
      await sleepImpl(pollIntervalMs);
    }
    throw new Error(`Timed out waiting for OTP email in worker-mail for ${email}`);
  }

  return { baseUrl: root, getDomains, pickAddress, getMessages, waitForOtp };
}
