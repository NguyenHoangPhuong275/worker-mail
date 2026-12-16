import { renderMailContent, renderAttachments } from "./mail-renderer.js?v=ui-3";

export const shortTime = (value) => new Date(value).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function senderLabel(raw) {
  const clean = (raw || "Không rõ người gửi").split("<")[0].replace(/^["']|["']$/g, "").trim();
  return clean || raw || "Không rõ người gửi";
}

function avatarTone(label) {
  const code = (label || "?").codePointAt(0) || 0;
  return String(code % 6);
}

function hasLiveOtp(mail) {
  const info = mail?.verification;
  return Boolean(info?.version === 2 && info.status === "detected" && info.code && info.code === mail.otp && (!info.expiresAt || info.expiresAt > Date.now()));
}

/** Owns DOM rendering, OTP expiry and attachment URL cleanup. */
export function createInboxView({ onSelect, onExpire }) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, document.getElementById(id));
    return elements.get(id);
  };
  let listKey = "", otp = "", otpTimer = 0, rendered = "", releaseAttachments = () => {};
  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    svg.setAttribute("aria-hidden", "true"); use.setAttribute("href", "#i-" + name); svg.append(use); return svg;
  }
  function applyListFilter() {
    const input = element("inbox-search");
    const query = (input?.value || "").trim().toLowerCase();
    for (const item of element("message-list").children) {
      item.hidden = Boolean(query && !item.dataset.search?.includes(query));
    }
  }
  function renderList(messages, selected) {
    element("message-count").textContent = String(messages.length);
    element("empty-state").hidden = messages.length > 0;
    const showList = messages.length > 0;
    element("message-list").hidden = !showList;
    const columns = document.querySelector(".list-columns");
    if (columns) columns.hidden = messages.length <= 1;
    const searchWrap = element("inbox-search-wrap");
    if (searchWrap) {
      searchWrap.hidden = messages.length < 3;
      if (messages.length < 3 && element("inbox-search")) element("inbox-search").value = "";
    }
    const signature = JSON.stringify(messages.map((mail) => [mail.id, mail.subject, mail.from, mail.receivedAt, mail.preview || "", hasLiveOtp(mail)]));
    if (signature !== listKey) {
      listKey = signature;
      const list = element("message-list"); list.replaceChildren();
      for (const mail of messages) {
        const button = document.createElement("button"); button.type = "button"; button.className = "message-row"; button.dataset.id = mail.id;
        button.setAttribute("aria-label", "Đọc thư: " + (mail.subject || "Không có tiêu đề"));
        const fromName = senderLabel(mail.from);
        const avatar = document.createElement("span"); avatar.className = "message-avatar"; avatar.setAttribute("aria-hidden", "true");
        avatar.dataset.tone = avatarTone(fromName); avatar.textContent = fromName.slice(0, 1).toUpperCase();
        const sender = document.createElement("span"); sender.className = "message-sender";
        const name = document.createElement("strong"); name.textContent = fromName;
        sender.append(name);
        const subject = document.createElement("span"); subject.className = "message-summary";
        const title = document.createElement("strong"); title.textContent = mail.subject || "(Không có tiêu đề)"; subject.append(title);
        const time = document.createElement("time"); time.textContent = shortTime(mail.receivedAt); time.dateTime = new Date(mail.receivedAt).toISOString();
        button.append(avatar, sender, subject, time);
        if (hasLiveOtp(mail)) {
          const tag = document.createElement("span"); tag.className = "message-otp-tag"; tag.textContent = "OTP";
          button.append(tag);
        }
        const previewText = (mail.preview || mail.text || "").replace(/\s+/g, " ").trim();
        if (previewText) {
          const preview = document.createElement("span"); preview.className = "message-preview"; preview.textContent = previewText;
          button.append(preview);
        }
        button.append(icon("arrow"));
        button.addEventListener("click", () => onSelect(mail.id));
        const item = document.createElement("li");
        item.dataset.search = (fromName + " " + (mail.subject || "") + " " + previewText).toLowerCase();
        item.append(button);
        list.append(item);
      }
      applyListFilter();
    }
    for (const row of element("message-list").querySelectorAll("button")) row.setAttribute("aria-pressed", String(row.dataset.id === selected));
  }
  function renderVerification(mail) {
    clearTimeout(otpTimer);
    otp = "";
    const info = mail.verification;
    const expired = info?.status === "expired" || (info?.expiresAt && info.expiresAt <= Date.now());
    const detected = info?.version === 2 && info.status === "detected" && info.code && info.code === mail.otp && !expired;
    element("otp-box").hidden = !detected; element("copy-otp").disabled = !detected;
    element("otp-notice").hidden = true;
    element("otp-value").textContent = "";
    if (info?.status === "ambiguous" || expired) {
      element("otp-notice").hidden = false;
      element("otp-notice").textContent = expired ? "Mã trong thư này đã hết hạn theo thời gian ghi trong email." : "Thư có nhiều mã xác thực khác nhau. Hãy kiểm tra nội dung bên dưới.";
    }
    if (!detected) return;
    otp = info.code;
    element("otp-label").textContent = info.label || "Mã xác thực (OTP)";
    element("otp-value").textContent = info.code;
    element("otp-context").textContent = "Nhận lúc " + shortTime(mail.receivedAt) + (info.expiresAt ? " · Hết hạn lúc " + shortTime(info.expiresAt) : "");
    if (info.expiresAt) otpTimer = setTimeout(() => {
      if (rendered !== mail.id) return;
      otp = ""; onExpire(); element("otp-box").hidden = true; element("copy-otp").disabled = true;
      element("otp-notice").textContent = "Mã trong thư này đã hết hạn theo thời gian ghi trong email.";
      element("otp-notice").hidden = false;
    }, Math.max(0, info.expiresAt - Date.now()));
  }
  function renderMessage(mail, scroll = false) {
    rendered = mail.id;
    const fromName = senderLabel(mail.from);
    element("reader-subject").textContent = mail.subject || "(Không có tiêu đề)";
    element("reader-from").textContent = mail.from || "Không rõ người gửi";
    element("reader-to").textContent = "Đến: " + mail.to;
    element("reader-time").textContent = new Date(mail.receivedAt).toLocaleString("vi-VN");
    const avatar = element("sender-avatar");
    avatar.textContent = fromName.slice(0, 1).toUpperCase();
    avatar.dataset.tone = avatarTone(fromName);
    renderVerification(mail);
    renderMailContent(element("reader-body"), mail);
    releaseAttachments(); releaseAttachments = renderAttachments(element("reader-attachments"), mail.attachments);
    const links = element("reader-links"); links.replaceChildren();
    if (!mail.html) for (const raw of mail.links || []) {
      try {
        const url = new URL(raw); if (!["https:", "http:"].includes(url.protocol)) continue;
        const anchor = document.createElement("a"); anchor.href = url.href; anchor.textContent = url.href; anchor.target = "_blank"; anchor.rel = "noopener noreferrer";
        const item = document.createElement("li"); item.append(anchor); links.append(item);
      } catch {}
    }
    element("activation-links").hidden = !links.children.length;
    element("empty-state").hidden = true; element("list-view").hidden = false; element("reader-view").hidden = false;
    if (scroll) element("reader-view").scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  function clearReader() {
    clearTimeout(otpTimer);
    rendered = ""; otp = ""; listKey = "";
    element("otp-box").hidden = true; element("otp-notice").hidden = true; element("copy-otp").disabled = true;
    releaseAttachments(); releaseAttachments = () => {};
    element("reader-view").hidden = true; element("reader-body").replaceChildren();
    element("reader-attachments").replaceChildren();
  }
  return { renderList, renderMessage, clearReader, applyListFilter, get otp() { return otp; } };
}
