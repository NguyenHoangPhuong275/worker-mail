import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import zlib from "node:zlib";
import { CookieJar } from "./cookie-jar.mjs";

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const TRANSIENT_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNABORTED", "ERR_STREAM_PREMATURE_CLOSE"]);

function parseProxy(proxyUrl) {
  if (!proxyUrl) return null;
  const parsed = new URL(proxyUrl);
  const auth = parsed.username || parsed.password
    ? "Basic " + Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString("base64")
    : "";
  return { host: parsed.hostname, port: Number(parsed.port || 80), auth };
}

function createTunnelAgent(proxyConfig) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 6, keepAliveMsecs: 15_000 });
  if (!proxyConfig) return agent;

  agent.createConnection = (options, cb) => {
    const connectHeaders = { Host: `${options.host}:${options.port || 443}` };
    if (proxyConfig.auth) connectHeaders["Proxy-Authorization"] = proxyConfig.auth;
    const req = http.request({
      host: proxyConfig.host,
      port: proxyConfig.port,
      method: "CONNECT",
      path: `${options.host}:${options.port || 443}`,
      headers: connectHeaders,
      agent: false,
    });
    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        const err = new Error(`Proxy CONNECT failed (${res.statusCode})`);
        err.statusCode = res.statusCode;
        return cb(err);
      }
      const tlsSocket = tls.connect({ socket, servername: options.host, ALPNProtocols: ["http/1.1"] });
      cb(null, tlsSocket);
    });
    req.once("error", cb);
    req.end();
  };
  return agent;
}

function decodeBody(stream, encoding) {
  return new Promise((resolve, reject) => {
    const enc = String(encoding || "").toLowerCase();
    const reader = enc === "br"
      ? stream.pipe(zlib.createBrotliDecompress())
      : enc === "gzip"
        ? stream.pipe(zlib.createGunzip())
        : enc === "deflate"
          ? stream.pipe(zlib.createInflate())
          : stream;
    const chunks = [];
    reader.on("data", (chunk) => chunks.push(chunk));
    reader.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    reader.on("error", reject);
  });
}

/** Creates a pooled HTTP keep-alive client with optional HTTP CONNECT proxy and Netscape cookie persistence. */
export function createMuseHttpClient({
  proxy = "http://127.0.0.1:60000",
  cookieJarPath,
  acceptLanguage = "ja-JP,ja;q=0.9",
  userAgent = DEFAULT_USER_AGENT,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  transportImpl,
} = {}) {
  const proxyConfig = parseProxy(proxy);
  const httpsAgent = createTunnelAgent(proxyConfig);
  const jar = CookieJar.loadFile(cookieJarPath);

  async function sendOnce(method, targetUrl, headers, payload, signal, timeoutMs) {
    if (transportImpl) return transportImpl(method, targetUrl, headers, payload, signal);
    const url = new URL(targetUrl);
    const isHttps = url.protocol === "https:";

    return new Promise((resolve, reject) => {
      const reqOptions = isHttps
        ? {
            hostname: url.hostname,
            port: url.port || 443,
            path: url.pathname + url.search,
            method,
            agent: httpsAgent,
            headers,
            signal,
            timeout: timeoutMs,
          }
        : proxyConfig
          ? {
              host: proxyConfig.host,
              port: proxyConfig.port,
              path: targetUrl,
              method,
              agent: false,
              headers: {
                ...headers,
                Host: url.host,
                ...(proxyConfig.auth ? { "Proxy-Authorization": proxyConfig.auth } : {}),
              },
              signal,
              timeout: timeoutMs,
            }
          : {
              hostname: url.hostname,
              port: url.port || 80,
              path: url.pathname + url.search,
              method,
              headers,
              signal,
              timeout: timeoutMs,
            };

      const mod = isHttps ? https : http;
      const req = mod.request(reqOptions, async (res) => {
        try {
          const text = await decodeBody(res, res.headers["content-encoding"]);
          resolve({ status: res.statusCode || 0, headers: res.headers, text });
        } catch (err) {
          reject(err);
        }
      });
      req.on("timeout", () => req.destroy(Object.assign(new Error("Request timeout"), { code: "ETIMEDOUT" })));
      req.on("error", reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  async function request(method, url, {
    body,
    headers = {},
    referer = "https://muse.ai/",
    accept = "*/*",
    secFetchDest = "empty",
    secFetchMode = "cors",
    retries = 2,
    timeoutMs = 30_000,
    signal,
  } = {}) {
    const payload = body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body));

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal?.aborted) throw new Error("Request aborted");
      const cookieHeader = jar.headerFor(url);
      const reqHeaders = {
        "User-Agent": userAgent,
        Accept: accept,
        "Accept-Encoding": "gzip, deflate, br",
        "Accept-Language": acceptLanguage,
        Referer: referer,
        "sec-fetch-dest": secFetchDest,
        "sec-fetch-mode": secFetchMode,
        "sec-fetch-site": "same-origin",
        "sec-ch-ua": '"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
        "sec-ch-prefers-color-scheme": "dark",
        ...(method !== "GET" ? { Origin: "https://muse.ai" } : {}),
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        ...(payload !== undefined ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}),
        ...headers,
      };

      try {
        const res = await sendOnce(method, url, reqHeaders, payload, signal, timeoutMs);
        jar.applySetCookies(url, res.headers["set-cookie"]);
        if (res.status === 502 && attempt < retries) {
          await sleepImpl(800 * (attempt + 1));
          continue;
        }
        let json = null;
        try { json = JSON.parse(res.text); } catch {}
        return { status: res.status, json, text: res.text, headers: res.headers };
      } catch (err) {
        const transient = TRANSIENT_CODES.has(err?.code) || err?.statusCode === 502;
        if (signal?.aborted || !transient || attempt >= retries) throw err;
        await sleepImpl(800 * (attempt + 1));
      }
    }
  }

  async function checkProxyIp() {
    const res = await sendOnce("GET", "http://ip-api.com/json", { "User-Agent": userAgent, Accept: "application/json" }, undefined, undefined, 10_000);
    if (res.status !== 200) return null;
    try { return JSON.parse(res.text); } catch { return null; }
  }

  function saveCookies() {
    jar.saveFile(cookieJarPath);
  }

  function close() {
    httpsAgent.destroy();
  }

  return { request, checkProxyIp, saveCookies, close, jar, proxy, cookieJarPath };
}
