import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { createMuseHttpClient, normalizeProxyUrl } from "./http-client.mjs";
import { runMuseAccount } from "./muse-flow.mjs";

const MUSE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ENV_PATH = join(MUSE_DIR, "..", ".env");

if (existsSync(DEFAULT_ENV_PATH)) {
  try { loadEnvFile(DEFAULT_ENV_PATH); } catch {}
}

export function getDefaultProxy() {
  return normalizeProxyUrl(process.env.MUSE_PROXY ?? "http://127.0.0.1:60000");
}

export const DEFAULT_MUSE_PATHS = Object.freeze({
  museDir: MUSE_DIR,
  uiDir: join(MUSE_DIR, "ui"),
  accountsFile: join(MUSE_DIR, "output", "accounts.jsonl"),
  cookiesDir: join(MUSE_DIR, "output", "cookies"),
  get defaultProxy() {
    return getDefaultProxy();
  },
});

/** Executes a single Muse account run with managed cookie-jar lifecycle (in-memory when saveCookies is false). */
export async function runManagedAccount({
  index = 1,
  proxy = getDefaultProxy(),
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

  const httpClient = createHttpClient({ proxy: normalizeProxyUrl(proxy), cookieJarPath });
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
  } catch (err) {
    if (cookieJarPath && existsSync(cookieJarPath)) {
      try { unlinkSync(cookieJarPath); } catch {}
    }
    throw err;
  } finally {
    httpClient.close?.();
  }
}
