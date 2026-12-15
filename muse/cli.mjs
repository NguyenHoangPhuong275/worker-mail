import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkerMailClient, loadWorkerMailConfig } from "./mail-client.mjs";
import { createMuseHttpClient } from "./http-client.mjs";
import { runConcurrentBatch, runMuseAccount } from "./muse-flow.mjs";
import { appendAccount } from "./store.mjs";

const MUSE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = join(MUSE_DIR, "output", "accounts.jsonl");
const DEFAULT_COOKIES_DIR = join(MUSE_DIR, "output", "cookies");

/** Parses CLI flags for the Muse + worker-mail runner. */
export function parseCliArgs(argv) {
  const options = {
    count: 1,
    concurrency: 1,
    inviteCode: process.env.MUSE_INVITE_CODE || "",
    activateOwnInvite: true,
    proxy: process.env.MUSE_PROXY ?? "http://127.0.0.1:60000",
    mailUrl: process.env.WORKER_MAIL_URL || "",
    region: "JP",
    otpTimeoutMs: 60_000,
    out: DEFAULT_OUT,
    cookiesDir: DEFAULT_COOKIES_DIR,
    saveCookies: true,
    help: false,
  };
  const nextValue = (i, flag) => {
    const val = argv[i + 1];
    if (val === undefined) throw new Error(`Missing value for ${flag}`);
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--count") options.count = Math.max(1, Number(nextValue(i++, arg)));
    else if (arg === "--concurrency") options.concurrency = Math.min(10, Math.max(1, Number(nextValue(i++, arg))));
    else if (arg === "--invite-code") options.inviteCode = nextValue(i++, arg).trim();
    else if (arg === "--no-own-invite") options.activateOwnInvite = false;
    else if (arg === "--proxy") options.proxy = nextValue(i++, arg);
    else if (arg === "--direct") options.proxy = "";
    else if (arg === "--mail-url") options.mailUrl = nextValue(i++, arg);
    else if (arg === "--region") options.region = nextValue(i++, arg).toUpperCase();
    else if (arg === "--otp-timeout") options.otpTimeoutMs = Math.max(5000, Number(nextValue(i++, arg)));
    else if (arg === "--out") options.out = nextValue(i++, arg);
    else if (arg === "--cookies-dir") options.cookiesDir = nextValue(i++, arg);
    else if (arg === "--no-save-cookies") options.saveCookies = false;
    else if (!arg.startsWith("-") && !options.inviteCode && /^[A-Za-z0-9]{4,16}$/.test(arg)) options.inviteCode = arg;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function usage() {
  console.log(`Usage: node muse/cli.mjs [options]

Options:
  --count <n>          Số tài khoản cần tạo (mặc định: 1)
  --concurrency <n>    Số luồng chạy song song (mặc định: 1, tối đa: 10)
  --invite-code <code> Mã mời của người khác để nhập (ví dụ: 65ORSA)
  --no-own-invite      Không kích hoạt mã mời riêng của tài khoản vừa tạo
  --proxy <url>        HTTP proxy (mặc định: http://127.0.0.1:60000)
  --direct             Chạy trực tiếp không qua proxy
  --mail-url <url>     URL worker-mail (mặc định: http://127.0.0.1:8787)
  --region <code>      Region gửi OTP (mặc định: JP)
  --otp-timeout <ms>   Thời gian chờ OTP từ worker-mail (mặc định: 60000)
  --out <file>         Tệp JSONL lưu tài khoản (mặc định: muse/output/accounts.jsonl)
  --no-save-cookies    Không lưu tệp cookie theo từng tài khoản
  -h, --help           Hiện hướng dẫn`);
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }

  const mailConfig = loadWorkerMailConfig({ mailUrl: options.mailUrl });
  const mailClient = createWorkerMailClient(mailConfig);
  const probeClient = createMuseHttpClient({ proxy: options.proxy });
  const proxyInfo = await probeClient.checkProxyIp().catch(() => null);
  probeClient.close();
  console.log(
    `[init] worker-mail=${mailConfig.baseUrl} proxy=${options.proxy || "direct"} concurrency=${options.concurrency}` +
      (proxyInfo ? ` ip=${proxyInfo.query} (${proxyInfo.countryCode}/${proxyInfo.isp})` : ""),
  );

  if (options.saveCookies) mkdirSync(options.cookiesDir, { recursive: true });
  mkdirSync(dirname(options.out), { recursive: true });

  const results = [];
  await runConcurrentBatch({
    count: options.count,
    concurrency: options.concurrency,
    runOne: async (index, total) => {
      const prefix = options.concurrency > 1 ? `[#${index}] ` : "";
      console.log(`\n=== Account ${index}/${total} ===`);
      const cookieJarPath = options.saveCookies
        ? join(options.cookiesDir, `account-${Date.now()}-${index}.txt`)
        : join(tmpdir(), `muse-cookies-${process.pid}-${Date.now()}-${index}.txt`);
      const httpClient = createMuseHttpClient({ proxy: options.proxy, cookieJarPath });
      try {
        const record = await runMuseAccount({
          mailClient,
          httpClient,
          inviteCode: options.inviteCode,
          activateOwnInvite: options.activateOwnInvite,
          region: options.region,
          otpTimeoutMs: options.otpTimeoutMs,
          log: (msg) => console.log(prefix + msg),
        });
        if (!options.saveCookies) record.cookieJarPath = null;
        appendAccount(options.out, record);
        results.push({ ok: true, email: record.email, ownInvite: record.ownInvite?.code ?? null });
        console.log(`${prefix}[done] ${record.email} -> saved to ${options.out}`);
      } catch (error) {
        results.push({ ok: false, error: error.message });
        console.error(`${prefix}[fail] ${error.message}`);
      } finally {
        if (!options.saveCookies) rmSync(cookieJarPath, { force: true });
      }
    },
  });

  const okCount = results.filter((r) => r.ok).length;
  console.log(`\nSummary: ${okCount}/${options.count} succeeded.`);
  if (okCount === 0) process.exit(1);
}

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === resolve(process.argv[1]).toLowerCase();
if (isEntrypoint) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
