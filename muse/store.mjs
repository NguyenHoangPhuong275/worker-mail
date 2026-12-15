import crypto from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const CSV_HEADERS = [
  "email",
  "otp",
  "frlAccountId",
  "viewerId",
  "vmId",
  "waitlistStatus",
  "hasCompletedActivation",
  "redeemedCode",
  "redeemStatus",
  "ownInviteCode",
  "ownInviteLink",
  "createdAt",
];

/** Writes UTF-8 text atomically via a same-directory temp file and rename. */
export function writeFileAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tempPath, content, "utf8");
    renameSync(tempPath, filePath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

function readAccountsChronological(filePath) {
  if (!filePath || !existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { rows.push(JSON.parse(trimmed)); } catch {}
  }
  return rows;
}

/** Reads saved Muse account records from a JSONL file (returned newest-first). */
export function readAccounts(filePath) {
  return readAccountsChronological(filePath).reverse();
}

/** Appends one account record to the JSONL store. */
export function appendAccount(filePath, record) {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

/** Updates the latest matching account record by email and atomically persists the JSONL store. */
export function updateAccount(filePath, email, updater) {
  if (!filePath || !existsSync(filePath)) return null;
  const rows = readAccountsChronological(filePath);
  const target = rows.findLastIndex((row) => row.email === email);
  if (target < 0) return null;
  const updated = typeof updater === "function" ? updater(rows[target]) : { ...rows[target], ...updater };
  rows[target] = updated;
  const serialized = rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "";
  writeFileAtomic(filePath, serialized);
  return updated;
}

/** Computes aggregate account metrics in a single pass. */
export function summarizeAccounts(accounts) {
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

/** Creates a stat-validated cached store over a JSONL accounts file to avoid redundant disk parses. */
export function createAccountStore(filePath) {
  let cached = null; // { mtimeMs, size, rows }

  function readStat() {
    if (!filePath) return null;
    return statSync(filePath, { throwIfNoEntry: false }) ?? null;
  }

  function list() {
    const st = readStat();
    if (!st) {
      cached = null;
      return [];
    }
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.rows;
    }
    const rows = readAccounts(filePath);
    cached = { mtimeMs: st.mtimeMs, size: st.size, rows };
    return rows;
  }

  function append(record) {
    const prev = cached;
    appendAccount(filePath, record);
    const st = readStat();
    if (st && prev) {
      cached = { mtimeMs: st.mtimeMs, size: st.size, rows: [record, ...prev.rows] };
    } else {
      cached = null;
    }
    return record;
  }

  function update(email, updater) {
    const updated = updateAccount(filePath, email, updater);
    if (!updated) return null;
    const st = readStat();
    if (st && cached) {
      const idx = cached.rows.findIndex((row) => row.email === email);
      if (idx >= 0) {
        const nextRows = cached.rows.slice();
        nextRows[idx] = updated;
        cached = { mtimeMs: st.mtimeMs, size: st.size, rows: nextRows };
        return updated;
      }
    }
    cached = null;
    return updated;
  }

  function findByEmail(email) {
    const normalized = String(email || "").trim().toLowerCase();
    if (!normalized) return null;
    return list().find((row) => row.email?.toLowerCase() === normalized) ?? null;
  }

  return {
    list,
    append,
    update,
    findByEmail,
    summarize: () => summarizeAccounts(list()),
  };
}

/** Formats saved accounts as CSV for export. */
export function accountsToCsv(accounts) {
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [CSV_HEADERS.join(",")];
  for (const row of accounts) {
    lines.push([
      row.email,
      row.otp,
      row.frlAccountId,
      row.viewerId,
      row.vm?.id,
      row.activationStatus?.status?.waitlistStatus,
      row.activationStatus?.status?.hasCompletedActivation,
      row.redeemResult?.code,
      row.redeemResult?.status,
      row.ownInvite?.code,
      row.ownInvite?.inviteLink,
      row.createdAt,
    ].map(esc).join(","));
  }
  return lines.join("\n");
}
