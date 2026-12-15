import crypto from "node:crypto";

const DEFAULT_TOS_TEXT =
  "次に進むことで、Muse利用規約およびMetaのAI利用規約に同意するものとします。これには利用者の権利と責任に関する重要な情報が含まれています。プライバシーに関するMuseのアプローチについて、詳しくはMuseプライバシーポリシーをご覧ください。";

const FIRST_NAMES = ["Kenji", "Haruto", "Ren", "Sora", "Kaito", "Yuki", "Takumi", "Daiki", "Aoi", "Hana"];
const LAST_NAMES = ["Sato", "Suzuki", "Takahashi", "Tanaka", "Watanabe", "Ito", "Kobayashi", "Nakamura"];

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
  const year = 1994 + crypto.randomInt(8);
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

/** Redeems an invite code on an authenticated Muse session. */
export async function redeemInviteCode({ httpClient, inviteCode }) {
  const redeem = await httpClient.request("POST", "https://muse.ai/api/hatch/invite-code/redeem", {
    referer: "https://muse.ai/?activation_view=setup",
    body: { code: inviteCode, supportsRedemptionStatus: true },
  });
  return { code: inviteCode, status: redeem.status, body: redeem.json ?? redeem.text };
}

/** Activates and fetches the account's own referral invite code. */
export async function activateOwnInviteCode({ httpClient }) {
  const postInvite = await httpClient.request("POST", "https://muse.ai/api/hatch/invite", {
    referer: "https://muse.ai/?activation_view=setup",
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

/** Checks final auth, activation, and invite redemption state for an authenticated session. */
export async function fetchAccountVerification({ httpClient }) {
  const authCheck = await httpClient.request("POST", "https://muse.ai/api/auth/check", {
    referer: "https://muse.ai/?activation_view=setup",
  });
  const homePage = await httpClient.request("GET", "https://muse.ai/", {
    referer: "https://muse.ai/?activation_view=setup",
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    secFetchDest: "document",
    secFetchMode: "navigate",
  });
  const inviteState = await httpClient.request("GET", "https://muse.ai/api/hatch/invite", {
    referer: "https://muse.ai/?activation_view=setup",
  });
  return {
    viewerId: authCheck.json?.viewer_id ?? null,
    authOutcome: authCheck.json?.outcome ?? null,
    activationStatus: extractAccessStatus(homePage.text),
    hasRedeemedInviteCode: inviteState.json?.has_redeemed_invite_code ?? null,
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
  log = () => {},
  onProgress = () => {},
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const step = (id, state, detail = "") => onProgress({ stepId: id, state, detail });

  step("mail", "running");
  const email = await mailClient.pickAddress();
  log(`[1] Email: ${email}`);
  const inboxBefore = await mailClient.getMessages(email);
  if (inboxBefore.status !== 200) {
    throw new Error(`worker-mail inbox check failed (${inboxBefore.status})`);
  }
  step("mail", "done", email);

  step("auth_start", "running");
  const waterfallId = crypto.randomUUID();
  const consent = await httpClient.request("GET", "https://muse.ai/api/consent/status", {
    referer: "https://muse.ai/?aymh_complete=1",
  });
  if (consent.status !== 200) throw new Error(`consent/status failed (${consent.status})`);

  const restart = await httpClient.request("POST", "https://muse.ai/api/auth/native/restart", {
    body: {},
    referer: "https://muse.ai/?aymh_complete=1",
    headers: { "X-Hatch-Waterfall-Id": waterfallId },
  });
  if (restart.status !== 201 || !restart.json?.csrf_token) {
    throw new Error(`native/restart failed (${restart.status}): ${restart.text.slice(0, 200)}`);
  }
  const csrfToken = restart.json.csrf_token;
  const authHeaders = {
    "X-Hatch-CSRF-Token": csrfToken,
    "X-Hatch-Caa-Reg-Entry-Point": "login_home",
    "X-Hatch-Waterfall-Id": waterfallId,
  };
  log(`[2] Auth started (${restart.json.flow_state})`);
  step("auth_start", "done");

  step("send_otp", "running");
  const sendOtp = await httpClient.request("POST", "https://muse.ai/api/auth/native/send-otp", {
    body: { contact_point: email, region },
    headers: authHeaders,
  });
  if (sendOtp.status !== 201 && sendOtp.status !== 200) {
    throw new Error(`native/send-otp failed (${sendOtp.status}): ${sendOtp.text.slice(0, 200)}`);
  }
  log(`[3] OTP requested, waiting on worker-mail...`);
  step("send_otp", "done");

  step("wait_otp", "running");
  const mailResult = await mailClient.waitForOtp(email, { timeoutMs: otpTimeoutMs, sleepImpl });
  log(`[4] OTP received: ${mailResult.otp} (${mailResult.source})`);
  step("wait_otp", "done", mailResult.otp);

  step("register", "running");
  const confirmOtp = await httpClient.request("POST", "https://muse.ai/api/auth/native/confirm-otp", {
    body: {
      otp_code: mailResult.otp,
      remember_device: true,
      supports_muse_link_transparency: true,
      security_key_related_origins: true,
    },
    headers: authHeaders,
  });
  if (confirmOtp.status !== 200) {
    throw new Error(`native/confirm-otp failed (${confirmOtp.status}): ${confirmOtp.text.slice(0, 200)}`);
  }

  const profile = randomProfile();
  const tosVersion = confirmOtp.json?.tos?.content_version || "ntm_create_account:default_v1_meta_account_v3+docs_v2";
  const regComplete = await httpClient.request("POST", "https://muse.ai/api/auth/native/register-completion", {
    body: {
      date_of_birth: profile.dob,
      first_name: profile.first,
      last_name: profile.last,
      tos_content_version: tosVersion,
      remember_device: true,
    },
    headers: authHeaders,
  });
  if (regComplete.status !== 200) {
    throw new Error(`register-completion failed (${regComplete.status}): ${regComplete.text.slice(0, 200)}`);
  }
  const frlAccountId = regComplete.json?.auth_meta_session?.frl_account_id ?? null;
  log(`[5] Registered: frl_account_id=${frlAccountId} (${profile.first} ${profile.last})`);
  await httpClient.request("POST", "https://muse.ai/api/auth/save-account", {
    referer: "https://muse.ai/access/disclosure",
  });
  step("register", "done", frlAccountId || "");

  step("disclosure", "running");
  const disclosurePage = await httpClient.request("GET", "https://muse.ai/access/disclosure", {
    referer: "https://muse.ai/",
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    secFetchDest: "document",
    secFetchMode: "navigate",
  });
  if (disclosurePage.status === 307 || disclosurePage.status === 302) {
    const accessPage = await httpClient.request("GET", "https://muse.ai/access", {
      referer: "https://muse.ai/",
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      secFetchDest: "document",
      secFetchMode: "navigate",
    });
    const accessStatus = extractAccessStatus(accessPage.text);
    if (accessStatus?.status?.isGeoGated) {
      throw new Error("Proxy/IP hiện tại bị Muse geo-gate (isGeoGated: true). Hãy đổi IP residential thuộc khu vực hỗ trợ.");
    }
  }

  const acceptTos = await httpClient.request("POST", "https://muse.ai/api/hatch/accept-tos", {
    referer: "https://muse.ai/access/disclosure",
    body: {
      saw_meta_ai_tos: false,
      client_request_timestamp: String(Math.floor(Date.now() / 1000)),
      entry_point: "web_onboarding_flow",
      nux_type: "ROW",
      disclosure_version: "HATCH_ROW_v0",
      disclosure_text: DEFAULT_TOS_TEXT,
    },
  });
  if (acceptTos.status !== 200 || !acceptTos.json?.success) {
    throw new Error(`accept-tos failed (${acceptTos.status}): ${acceptTos.text.slice(0, 200)}`);
  }
  log(`[6] Accepted disclosure TOS`);
  await httpClient.request("POST", "https://muse.ai/api/hatch/stateful-sharing", {
    referer: "https://muse.ai/",
  });
  step("disclosure", "done");

  step("setup_vm", "running");
  // Loading /?activation_view=setup triggers VM assignment before invite-code/redeem works reliably.
  const setupPage = await httpClient.request("GET", "https://muse.ai/?activation_view=setup", {
    referer: "https://muse.ai/access/disclosure",
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    secFetchDest: "document",
    secFetchMode: "navigate",
  });
  if (setupPage.status !== 200) {
    throw new Error(`setup page failed (${setupPage.status})`);
  }

  const session = await httpClient.request("GET", "https://muse.ai/api/session?vm_state=live", {
    referer: "https://muse.ai/?activation_view=setup",
  });
  const vmId = session.json?.vm_id ?? null;
  const endpointUrl = session.json?.endpoint_url ?? null;
  let vmWakeStatus = null;
  let hatchTokenStatus = null;

  if (vmId) {
    const wake = await httpClient.request("POST", "https://muse.ai/api/hatch/vm/wake", {
      referer: "https://muse.ai/?activation_view=setup",
      body: {
        vm_id: vmId,
        retry_count: 0,
        connect_attempt_id: crypto.randomUUID(),
        wake_trigger: "mount",
        open_id: crypto.randomUUID(),
        away_ms: 0,
      },
    });
    vmWakeStatus = wake.status;
    const token = await httpClient.request("POST", "https://muse.ai/api/hatch/token", {
      referer: "https://muse.ai/?activation_view=setup",
      body: { vmAddress: endpointUrl, vmName: vmId, force_refresh: true },
    });
    hatchTokenStatus = token.status;
  }
  log(`[7] VM session=${session.json?.status ?? "unknown"} vm_id=${vmId}`);
  step("setup_vm", "done", vmId || "");

  let redeemResult = null;
  if (inviteCode) {
    step("redeem", "running", inviteCode);
    redeemResult = await redeemInviteCode({ httpClient, inviteCode });
    log(`[8] Redeem ${inviteCode}: ${redeemResult.status} ${redeemResult.body?.redemptionStatus || redeemResult.body?.reason || ""}`);
    step("redeem", redeemResult.status === 200 ? "done" : "warn", String(redeemResult.status));
  } else {
    step("redeem", "skipped");
  }

  let ownInvite = null;
  if (activateOwnInvite) {
    step("own_invite", "running");
    const activated = await activateOwnInviteCode({ httpClient });
    ownInvite = activated.ownInvite;
    if (ownInvite) {
      log(`[9] Own invite code activated: ${ownInvite.code}`);
      step("own_invite", "done", ownInvite.code);
    } else {
      step("own_invite", "warn", String(activated.status));
    }
  } else {
    step("own_invite", "skipped");
  }

  const verification = await fetchAccountVerification({ httpClient });
  return {
    email,
    profile,
    otp: mailResult.otp,
    otpSource: mailResult.source,
    frlAccountId,
    viewerId: verification.viewerId,
    authOutcome: verification.authOutcome,
    vm: { id: vmId, endpointUrl, sessionStatus: session.json?.status ?? null, wakeStatus: vmWakeStatus, tokenStatus: hatchTokenStatus },
    redeemResult,
    ownInvite,
    hasRedeemedInviteCode: verification.hasRedeemedInviteCode,
    activationStatus: verification.activationStatus,
    cookieJarPath: httpClient.cookieJarPath ?? null,
    createdAt: new Date().toISOString(),
  };
}
