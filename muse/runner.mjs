import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMuseHttpClient } from "./http-client.mjs";
import { runMuseAccount } from "./muse-flow.mjs";

const MUSE_DIR = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_MUSE_PATHS = Object.freeze({
  museDir: MUSE_DIR,
  uiDir: join(MUSE_DIR, "ui"),
  accountsFile: join(MUSE_DIR, "output", "accounts.jsonl"),
  cookiesDir: join(MUSE_DIR, "output", "cookies"),
  defaultProxy: process.env.MUSE_PROXY ?? "http://127.0.0.1:60000",
});

/** Executes a single Muse account run with managed cookie-jar lifecycle (in-memory when saveCookies is false). */
export async function runManagedAccount({
  index = 1,
  proxy = DEFAULT_MUSE_PATHS.defaultProxy,
  cookiesDir = DEFAULT_MUSE_PATHS.cookiesDir,
  saveCookies = true,
  mailClient,
  createHttpClient = createMuseHttpClient,
  runAccountFn = runMuseAccount,
  inviteCode = "",
  activateOwnInvite = true,
  region = "JP",
  otpTimeoutMs = 60_000,
  signal,
  log,
  onProgress,
}) {
  let cookieJarPath = null;
  if (saveCookies) {
    mkdirSync(cookiesDir, { recursive: true });
    cookieJarPath = join(cookiesDir, `account-${Date.now()}-${index}.txt`);
  }

  const httpClient = createHttpClient({ proxy, cookieJarPath });
  try {
    const record = await runAccountFn({
      mailClient,
      httpClient,
      inviteCode,
      activateOwnInvite,
      region,
      otpTimeoutMs,
      signal,
      log,
      onProgress,
    });
    if (!saveCookies) record.cookieJarPath = null;
    else if (!record.cookieJarPath && cookieJarPath) record.cookieJarPath = cookieJarPath;
    return record;
  } finally {
    httpClient.close?.();
  }
}
