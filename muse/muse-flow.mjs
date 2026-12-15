import crypto from "node:crypto";

const MUSE_ORIGIN = "https://muse.ai";
const SETUP_REFERER = `${MUSE_ORIGIN}/?activation_view=setup`;
const HTML_NAV_OPTS = Object.freeze({
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  secFetchDest: "document",
  secFetchMode: "navigate",
});

const DEFAULT_TOS_TEXT =
  "次に進むことで、Muse利用規約およびMetaのAI利用規約に同意するものとします。これには利用者の権利と責任に関する重要な情報が含まれています。プライバシーに関するMuseのアプローチについて、詳しくはMuseプライバシーポリシーをご覧ください。";

const FIRST_NAMES = [
  "Kenji", "Haruto", "Ren", "Sora", "Kaito", "Yuki", "Takumi", "Daiki",
  "Aoi", "Hana", "Yuto", "Riku", "Minato", "Itsuki", "Hinata", "Shota",
  "Kenta", "Tsubasa", "Ryota", "Yuma", "Haruka", "Miyu", "Sakura", "Yui",
  "Mei", "Rina", "Akari", "Nanami", "Koharu", "Saki", "Ayaka", "Natsuki",
];
const LAST_NAMES = [
  "Sato", "Suzuki", "Takahashi", "Tanaka", "Watanabe", "Ito", "Kobayashi", "Nakamura",
  "Yamamoto", "Yoshida", "Yamada", "Sasaki", "Yamaguchi", "Matsumoto", "Inoue", "Kimura",
  "Hayashi", "Shimizu", "Yamazaki", "Mori", "Abe", "Ikeda", "Hashimoto", "Ishikawa",
  "Ogawa", "Maeda", "Fujita", "Okada", "Goto", "Hasegawa", "Murakami", "Kondo",
];

export const FLOW_STEPS = [
  { id: "mail", label: "Sinh email" },
  { id: "auth_start", label: "Khởi tạo Auth" },
  { id: "send_otp", label: "Gửi OTP" },
  { id: "wait_otp", label: "Nhận OTP" },
  { id: "register", label: "Đăng ký" },
  { id: "disclosure", label: "Chấp nhận TOS" },
  { id: "setup_vm", label: "Cấp & Wake VM" },
  { id: "redeem", label: "Nhập mã mời" },
  { id: "own_invite", label: "Kích hoạt mã riêng" },
];

/** Generates a random profile for Muse account registration completion. */
export function randomProfile() {
  const year = 1990 + crypto.randomInt(13);
  const month = String(1 + crypto.randomInt(12)).padStart(2, "0");
  const day = String(1 + crypto.randomInt(28)).padStart(2, "0");
  return {
    first: FIRST_NAMES[crypto.randomInt(FIRST_NAMES.length)],
    last: LAST_NAMES[crypto.randomInt(LAST_NAMES.length)],
    dob: `${year}-${month}-${day}`,
  };
}

/** Parses Next.js ActivationStatusCheckReporter status payload from Muse HTML. */
export function extractAccessStatus(html) {
  if (!html) return null;
  const normalized = html.replace(/\\"/g, '"');
  const dest = normalized.match(/"resolvedDestination":"([^"]+)"/)?.[1] ?? null;
  const statusMatch = normalized.match(/"status":(\{[^}]*"isGeoGated":[^}]+\})/);
  if (!statusMatch) return null;
  try {
    return { resolvedDestination: dest, status: JSON.parse(statusMatch[1]) };
  } catch {
    return null;
  }
}

const REDEEM_REASON_LABELS = Object.freeze({
  already_redeemed: "tài khoản này đã áp dụng mã trước đó",
  invalid_code: "mã giới thiệu không hợp lệ",
  expired: "mã giới thiệu đã hết hạn",
  max_uses_reached: "mã giới thiệu đã hết lượt sử dụng",
});

/** Formats a failed Muse HTTP response into a concise, business-friendly Vietnamese message. */
export function formatMuseHttpError(stepName, res) {
  const status = res?.status ?? 0;
  const body = res?.json && typeof res.json === "object" ? res.json : null;
  const type = String(body?.type || "").trim();
  const title = String(body?.title || "").trim();
  const detail = String(body?.detail || body?.message || body?.error || "").trim();

  if (type === "registrationBlocked") {
    return "Hệ thống tạm từ chối tạo tài khoản mới, cần đổi IP mạng";
  }
  if (type === "checkpointRequired") {
    return "Tài khoản yêu cầu xác minh bảo mật, cần đổi IP mạng";
  }
  if (type === "rateLimited" || status === 429) {
    return "Tần suất thao tác quá nhanh, hãy chạy chậm lại hoặc đổi IP";
  }
  if (status === 401 || status === 403) {
    return `${stepName} bị từ chối truy cập, cần kiểm tra lại phiên hoặc đổi IP mạng`;
  }
  if (status >= 500) {
    return `${stepName} tạm thời gián đoạn từ phía hệ thống Muse`;
  }
  if (body && (title || detail || type)) {
    const cleanDetail = detail && !/[^\x00-\x7F\u00C0-\u1EF9]/.test(detail) ? detail : "";
    const reason = [title || type, cleanDetail && cleanDetail !== title ? cleanDetail : ""].filter(Boolean).join(" · ");
    return `${stepName} chưa hoàn thành (${reason})`;
  }
  return `${stepName} chưa hoàn thành${status ? ` (mã phản hồi ${status})` : ""}`;
}

/** Creates a structured Error with HTTP status and Muse error type metadata for upstream diagnostics. */
export function createMuseHttpError(stepName, res) {
  const err = new Error(formatMuseHttpError(stepName, res));
  err.httpStatus = res?.status ?? 0;
  err.stepName = stepName;
  const body = res?.json && typeof res.json === "object" ? res.json : null;
  err.museErrorType = String(body?.type || "").trim() || null;
  if (body?.checkpoint_url) err.checkpointUrl = String(body.checkpoint_url);
  return err;
}

/** Starts Muse native auth flow and returns CSRF token + correlated headers. */
export async function startAuthFlow(httpClient, signal) {
  const waterfallId = crypto.randomUUID();
  const referer = `${MUSE_ORIGIN}/?aymh_complete=1`;
  const consent = await httpClient.request("GET", `${MUSE_ORIGIN}/api/consent/status`, { referer, signal });
  if (consent.status !== 200) throw createMuseHttpError("Khởi tạo phiên", consent);

  const restart = await httpClient.request("POST", `${MUSE_ORIGIN}/api/auth/native/restart`, {
    body: {},
    referer,
    headers: { "X-Hatch-Waterfall-Id": waterfallId },
    signal,
  });
  if (restart.status !== 201 || !restart.json?.csrf_token) {
    throw createMuseHttpError("Khởi tạo xác thực", restart);
  }
  return {
    flowState: restart.json.flow_state,
    authHeaders: {
      "X-Hatch-CSRF-Token": restart.json.csrf_token,
      "X-Hatch-Caa-Reg-Entry-Point": "login_home",
      "X-Hatch-Waterfall-Id": waterfallId,
    },
  };
}

/** Requests email OTP, waits via worker-mail live/poll, and confirms OTP code. */
export async function requestAndConfirmOtp(httpClient, mailClient, { email, region, authHeaders, otpTimeoutMs, signal, sleepImpl, log, step }) {
  step("send_otp", "running");
  const sendOtp = await httpClient.request("POST", `${MUSE_ORIGIN}/api/auth/native/send-otp`, {
    body: { contact_point: email, region },
    headers: authHeaders,
    signal,
  });
  if (sendOtp.status !== 201 && sendOtp.status !== 200) {
    throw createMuseHttpError("Gửi mã xác nhận", sendOtp);
  }
  log("Đã gửi mã xác nhận về hộp thư, đang chờ thư đến…", { tag: "OTP", level: "info" });
  step("send_otp", "done");

  step("wait_otp", "running");
  const mailResult = await mailClient.waitForOtp(email, { timeoutMs: otpTimeoutMs, signal, sleepImpl });
  log(`Đã nhận mã xác nhận ${mailResult.otp}`, { tag: "OTP", level: "step" });
  step("wait_otp", "done", mailResult.otp);

  step("register", "running");
  const confirmOtp = await httpClient.request("POST", `${MUSE_ORIGIN}/api/auth/native/confirm-otp`, {
    body: {
      otp_code: mailResult.otp,
      remember_device: true,
      supports_muse_link_transparency: true,
      security_key_related_origins: true,
    },
    headers: authHeaders,
    signal,
  });
  if (confirmOtp.status !== 200) {
    throw createMuseHttpError("Xác thực mã xác nhận", confirmOtp);
  }
  return {
    otp: mailResult.otp,
    otpSource: mailResult.source,
    tosVersion: confirmOtp.json?.tos?.content_version || "ntm_create_account:default_v1_meta_account_v3+docs_v2",
  };
}

/** Completes registration profile and saves one-tap account state. */
export async function completeRegistration(httpClient, { authHeaders, tosVersion, signal, log }) {
  const profile = randomProfile();
  const regComplete = await httpClient.request("POST", `${MUSE_ORIGIN}/api/auth/native/register-completion`, {
    body: {
      date_of_birth: profile.dob,
      first_name: profile.first,
      last_name: profile.last,
      tos_content_version: tosVersion,
      remember_device: true,
    },
    headers: authHeaders,
    signal,
  });
  if (regComplete.status !== 200) {
    throw createMuseHttpError("Hoàn tất đăng ký", regComplete);
  }
  const frlAccountId = regComplete.json?.auth_meta_session?.frl_account_id ?? null;
  log(
    frlAccountId
      ? `Tạo hồ sơ ${profile.first} ${profile.last} thành công · Mã tài khoản ${frlAccountId}`
      : `Tạo hồ sơ ${profile.first} ${profile.last} thành công`,
    { tag: "REG", level: "step" },
  );
  await httpClient.request("POST", `${MUSE_ORIGIN}/api/auth/save-account`, {
    referer: `${MUSE_ORIGIN}/access/disclosure`,
    signal,
  });
  return { profile, frlAccountId };
}

/** Accepts ROW disclosure TOS; inspects /access only on 403 to detect geo-gating without extra SSR fetches. */
export async function acceptDisclosureTos(httpClient, { signal, log }) {
  const acceptTos = await httpClient.request("POST", `${MUSE_ORIGIN}/api/hatch/accept-tos`, {
    referer: `${MUSE_ORIGIN}/access/disclosure`,
    signal,
    body: {
      saw_meta_ai_tos: false,
      client_request_timestamp: String(Math.floor(Date.now() / 1000)),
      entry_point: "web_onboarding_flow",
      nux_type: "ROW",
      disclosure_version: "HATCH_ROW_v0",
      disclosure_text: DEFAULT_TOS_TEXT,
    },
  });
  if (acceptTos.status === 403 && acceptTos.json?.type !== "checkpointRequired") {
    const accessPage = await httpClient.request("GET", `${MUSE_ORIGIN}/access`, {
      ...HTML_NAV_OPTS,
      referer: `${MUSE_ORIGIN}/`,
      signal,
    });
    if (extractAccessStatus(accessPage.text)?.status?.isGeoGated) {
      throw new Error("Khu vực mạng hiện tại chưa được Muse hỗ trợ (geo-gate), hãy đổi sang IP dân cư tại khu vực hợp lệ.");
    }
  }
  if (acceptTos.status !== 200 || !acceptTos.json?.success) {
    throw createMuseHttpError("Xác nhận điều khoản", acceptTos);
  }
  log("Đã đồng ý điều khoản sử dụng", { tag: "TOS", level: "info" });
}

/** Provisions Muse VM via setup view, fetches session, and wakes/mints VM token over the active session. */
export async function provisionAndWakeVm(httpClient, { signal, log }) {
  await httpClient.request("POST", `${MUSE_ORIGIN}/api/hatch/stateful-sharing`, { referer: `${MUSE_ORIGIN}/`, signal });
  const setupPage = await httpClient.request("GET", SETUP_REFERER, { ...HTML_NAV_OPTS, referer: `${MUSE_ORIGIN}/access/disclosure`, signal });
  if (setupPage.status !== 200) throw createMuseHttpError("Khởi tạo không gian làm việc", setupPage);

  const session = await httpClient.request("GET", `${MUSE_ORIGIN}/api/session?vm_state=live`, {
    referer: SETUP_REFERER,
    signal,
  });
  const vmId = session.json?.vm_id ?? null;
  const endpointUrl = session.json?.endpoint_url ?? null;
  let vmWakeStatus = null;
  let hatchTokenStatus = null;

  if (vmId) {
    const [wake, token] = await Promise.all([
      httpClient.request("POST", `${MUSE_ORIGIN}/api/hatch/vm/wake`, {
        referer: SETUP_REFERER,
        signal,
        body: {
          vm_id: vmId,
          retry_count: 0,
          connect_attempt_id: crypto.randomUUID(),
          wake_trigger: "mount",
          open_id: crypto.randomUUID(),
          away_ms: 0,
        },
      }),
      httpClient.request("POST", `${MUSE_ORIGIN}/api/hatch/token`, {
        referer: SETUP_REFERER,
        signal,
        body: { vmAddress: endpointUrl, vmName: vmId, force_refresh: true },
      }),
    ]);
    vmWakeStatus = wake.status;
    hatchTokenStatus = token.status;
  }

  const shortVm = vmId ? `${vmId.slice(0, 8)}…` : "";
  const statusLabel = vmWakeStatus === 200 ? "Sẵn sàng sử dụng" : "Đang chờ khởi động";
  log(
    vmId ? `Đã kích hoạt không gian làm việc ${shortVm} · ${statusLabel}` : "Chưa nhận được không gian làm việc từ hệ thống",
    { tag: "VM", level: vmId ? "step" : "warn" },
  );
  return { id: vmId, endpointUrl, sessionStatus: session.json?.status ?? null, wakeStatus: vmWakeStatus, tokenStatus: hatchTokenStatus };
}

/** Redeems an invite code on an authenticated Muse session. */
export async function redeemInviteCode({ httpClient, inviteCode, signal }) {
  const redeem = await httpClient.request("POST", `${MUSE_ORIGIN}/api/hatch/invite-code/redeem`, {
    referer: SETUP_REFERER,
    signal,
    body: { code: inviteCode, supportsRedemptionStatus: true },
  });
  return { code: inviteCode, status: redeem.status, body: redeem.json ?? redeem.text };
}

/** Activates and fetches the account's own referral invite code. */
export async function activateOwnInviteCode({ httpClient, signal }) {
  const postInvite = await httpClient.request("POST", `${MUSE_ORIGIN}/api/hatch/invite`, {
    referer: SETUP_REFERER,
    signal,
  });
  if (postInvite.status !== 200 || !postInvite.json?.code) {
    return { status: postInvite.status, ownInvite: null, error: postInvite.json?.detail || postInvite.text.slice(0, 200) };
  }
  return {
    status: 200,
    ownInvite: {
      code: postInvite.json.code,
      inviteLink: postInvite.json.invite_link,
      maxUses: postInvite.json.max_uses,
      useCount: postInvite.json.use_count,
    },
  };
}

/** Redeems external invite code and/or activates the account's own invite code. */
export async function processInvites(httpClient, { inviteCode, activateOwnInvite, signal, log, step }) {
  let redeemResult = null;
  if (inviteCode) {
    step("redeem", "running", inviteCode);
    redeemResult = await redeemInviteCode({ httpClient, inviteCode, signal });
    const redeemOk = redeemResult.status === 200;
    const rawReason = redeemResult.body?.reason || redeemResult.body?.detail || "";
    const reasonText = REDEEM_REASON_LABELS[rawReason] || rawReason;
    log(
      redeemOk
        ? `Áp dụng mã giới thiệu ${inviteCode} thành công`
        : `Chưa áp dụng được mã giới thiệu ${inviteCode}${reasonText ? ` (${reasonText})` : ""}`,
      { tag: "BUFF", level: redeemOk ? "success" : "warn" },
    );
    step("redeem", redeemOk ? "done" : "warn", String(redeemResult.status));
  } else {
    step("redeem", "skipped");
  }

  let ownInvite = null;
  if (activateOwnInvite) {
    step("own_invite", "running");
    const activated = await activateOwnInviteCode({ httpClient, signal });
    ownInvite = activated.ownInvite;
    if (ownInvite) {
      const used = Number(ownInvite.useCount) || 0;
      const max = Number(ownInvite.maxUses) || 30;
      const quotaText = used === 0 ? `Còn ${max}/${max} lượt` : `Đã dùng ${used}/${max} lượt`;
      log(`Đã mở mã giới thiệu riêng ${ownInvite.code} · ${quotaText}`, { tag: "CODE", level: "success" });
      step("own_invite", "done", ownInvite.code);
    } else {
      log("Chưa tạo được mã giới thiệu riêng cho tài khoản này", { tag: "CODE", level: "warn" });
      step("own_invite", "warn", String(activated.status));
    }
  } else {
    step("own_invite", "skipped");
  }
  return { redeemResult, ownInvite };
}

/** Checks final auth, invite redemption state, and optionally full home SSR status. */
export async function fetchAccountVerification({ httpClient, skipHomePage = false, signal }) {
  const [authCheck, inviteState, homePage] = await Promise.all([
    httpClient.request("POST", `${MUSE_ORIGIN}/api/auth/check`, { referer: SETUP_REFERER, signal }),
    httpClient.request("GET", `${MUSE_ORIGIN}/api/hatch/invite`, { referer: SETUP_REFERER, signal }),
    skipHomePage
      ? Promise.resolve(null)
      : httpClient.request("GET", `${MUSE_ORIGIN}/`, { ...HTML_NAV_OPTS, referer: SETUP_REFERER, signal }),
  ]);
  const validated = authCheck.json?.outcome === "validated";
  const extracted = homePage ? extractAccessStatus(homePage.text) : null;
  return {
    viewerId: authCheck.json?.viewer_id ?? null,
    authOutcome: authCheck.json?.outcome ?? null,
    hasRedeemedInviteCode: inviteState.json?.has_redeemed_invite_code ?? null,
    activationStatus: extracted || {
      resolvedDestination: validated ? "main_app" : null,
      status: { waitlistStatus: validated ? "admitted" : null, isTosAccepted: true, isGeoGated: false, hasHatchAccess: validated, hasCompletedActivation: validated },
    },
  };
}

/** Runs end-to-end registration, activation, VM provisioning, and invite handling for 1 Muse account. */
export async function runMuseAccount({
  mailClient,
  httpClient,
  inviteCode = "",
  activateOwnInvite = true,
  region = "JP",
  otpTimeoutMs = 60_000,
  signal,
  log = () => {},
  onProgress = () => {},
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const step = (id, state, detail = "") => onProgress({ stepId: id, state, detail });

  try {
    step("mail", "running");
    const email = await mailClient.pickAddress();
    log(`Cấp hộp thư mới ${email}`, { tag: "MAIL", level: "info" });
    step("mail", "done", email);

    step("auth_start", "running");
    const { authHeaders } = await startAuthFlow(httpClient, signal);
    log("Đã kết nối hệ thống Muse, sẵn sàng đăng ký", { tag: "AUTH", level: "info" });
    step("auth_start", "done");

    const { otp, otpSource, tosVersion } = await requestAndConfirmOtp(httpClient, mailClient, {
      email, region, authHeaders, otpTimeoutMs, signal, sleepImpl, log, step,
    });
    const { profile, frlAccountId } = await completeRegistration(httpClient, { authHeaders, tosVersion, signal, log });
    step("register", "done", frlAccountId || "");

    step("disclosure", "running");
    await acceptDisclosureTos(httpClient, { signal, log });
    step("disclosure", "done");

    step("setup_vm", "running");
    const vm = await provisionAndWakeVm(httpClient, { signal, log });
    step("setup_vm", "done", vm.id || "");

    const { redeemResult, ownInvite } = await processInvites(httpClient, { inviteCode, activateOwnInvite, signal, log, step });
    const verification = await fetchAccountVerification({
      httpClient,
      skipHomePage: redeemResult?.status === 200 || Boolean(vm.id),
      signal,
    });

    const record = {
      email,
      profile,
      otp,
      otpSource,
      frlAccountId,
      viewerId: verification.viewerId,
      authOutcome: verification.authOutcome,
      vm,
      redeemResult,
      ownInvite,
      hasRedeemedInviteCode: verification.hasRedeemedInviteCode,
      activationStatus: verification.activationStatus,
      cookieJarPath: httpClient.cookieJarPath ?? null,
      createdAt: new Date().toISOString(),
    };
    httpClient.saveCookies?.();
    return record;
  } finally {
    httpClient.close?.();
  }
}

/** Runs `count` tasks with bounded concurrency, stopping cleanly when `signal` aborts. */
export async function runConcurrentBatch({ count, concurrency = 1, signal, runOne }) {
  const total = Math.max(1, Number(count) || 1);
  const workers = Math.max(1, Math.min(total, Number(concurrency) || 1));
  let cursor = 0;

  async function worker() {
    while (!signal?.aborted) {
      const index = cursor++;
      if (index >= total) break;
      await runOne(index + 1, total);
    }
  }

  await Promise.all(Array.from({ length: workers }, () => worker()));
}
