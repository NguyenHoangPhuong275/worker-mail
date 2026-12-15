import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const TRANSIENT_EXIT_CODES = new Set([7, 28, 35, 52, 56]);

/** Parses curl output terminated with a __HTTP_CODE__ marker. */
export function parseCurlOutput(stdout) {
  const marker = "\n__HTTP_CODE__:";
  const idx = stdout.lastIndexOf(marker);
  const text = idx >= 0 ? stdout.slice(0, idx) : stdout;
  const status = idx >= 0 ? Number(stdout.slice(idx + marker.length).trim()) : 0;
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status, json, text };
}

/** Creates an HTTP client backed by curl.exe with cookie jar and optional HTTP proxy. */
export function createMuseHttpClient({
  proxy = "http://127.0.0.1:60000",
  cookieJarPath,
  acceptLanguage = "ja-JP,ja;q=0.9",
  userAgent = DEFAULT_USER_AGENT,
  execImpl = execFileAsync,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  async function runCurl(args, retries = 2) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const { stdout } = await execImpl("curl.exe", args, { maxBuffer: 10 * 1024 * 1024 });
        const parsed = parseCurlOutput(stdout);
        if (parsed.status === 502 && attempt < retries) {
          await sleepImpl(1000 * (attempt + 1));
          continue;
        }
        return parsed;
      } catch (error) {
        lastError = error;
        if (!TRANSIENT_EXIT_CODES.has(Number(error?.code)) || attempt >= retries) {
          const stderr = String(error?.stderr || "").trim();
          if (stderr) throw new Error(stderr);
          throw error;
        }
        await sleepImpl(1000 * (attempt + 1));
      }
    }
    throw lastError;
  }

  async function request(method, url, {
    body,
    headers = {},
    referer = "https://muse.ai/",
    accept = "*/*",
    secFetchDest = "empty",
    secFetchMode = "cors",
    retries = 2,
  } = {}) {
    const args = ["-sS", "--max-time", "30"];
    if (proxy) args.push("-x", proxy);
    if (cookieJarPath) args.push("-b", cookieJarPath, "-c", cookieJarPath);
    args.push(
      "-X", method,
      "-w", "\n__HTTP_CODE__:%{http_code}",
      "-H", `User-Agent: ${userAgent}`,
      "-H", `Accept: ${accept}`,
      "-H", `Accept-Language: ${acceptLanguage}`,
      "-H", `Referer: ${referer}`,
      "-H", `sec-fetch-dest: ${secFetchDest}`,
      "-H", `sec-fetch-mode: ${secFetchMode}`,
      "-H", "sec-fetch-site: same-origin",
      "-H", 'sec-ch-ua: "Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"',
      "-H", "sec-ch-ua-mobile: ?0",
      "-H", 'sec-ch-ua-platform: "Windows"',
      "-H", "sec-ch-prefers-color-scheme: dark",
    );
    if (method !== "GET") args.push("-H", "Origin: https://muse.ai");
    for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
    if (body !== undefined) {
      args.push("-H", "Content-Type: application/json");
      args.push("-d", typeof body === "string" ? body : JSON.stringify(body));
    }
    args.push(url);
    return runCurl(args, retries);
  }

  async function checkProxyIp() {
    const args = ["-sS", "--max-time", "10", "-w", "\n__HTTP_CODE__:%{http_code}"];
    if (proxy) args.push("-x", proxy);
    args.push("http://ip-api.com/json");
    const res = await runCurl(args, 1);
    return res.status === 200 ? res.json : null;
  }

  return { request, checkProxyIp, proxy, cookieJarPath };
}
