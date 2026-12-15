import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Reads saved Muse account records from a JSONL file (oldest-to-newest in file, returned newest-first). */
export function readAccounts(filePath) {
  if (!filePath || !existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { rows.push(JSON.parse(trimmed)); } catch {}
  }
  return rows.reverse();
}

/** Appends one account record to the JSONL store. */
export function appendAccount(filePath, record) {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(record) + "\n", "utf8");
}

/** Updates the latest matching account record by email and persists the JSONL store. */
export function updateAccount(filePath, email, updater) {
  if (!filePath || !existsSync(filePath)) return null;
  const rows = readAccounts(filePath).reverse();
  const target = rows.findLastIndex((row) => row.email === email);
  if (target < 0) return null;
  const updated = typeof updater === "function" ? updater(rows[target]) : { ...rows[target], ...updater };
  rows[target] = updated;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), "utf8");
  return updated;
}

/** Formats saved accounts as CSV for export. */
export function accountsToCsv(accounts) {
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const header = [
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
  const lines = [header.join(",")];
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
