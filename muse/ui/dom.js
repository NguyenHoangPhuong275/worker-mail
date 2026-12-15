const THEME_KEY = "muse-ui-theme";
const SVG_NS = "http://www.w3.org/2000/svg";

let toastTimer = 0;

export const $ = (id) => document.getElementById(id);

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function icon(id, cls = "ic ic-xs") {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}

export function toast(msg, variant = "info") {
  const node = $("toast");
  const msgEl = $("toast-msg");
  const iconWrap = $("toast-icon");
  if (!node || !msgEl) return;

  msgEl.textContent = msg;
  const iconId = variant === "ok" ? "ic-check" : "ic-info";
  iconWrap?.replaceChildren(icon(iconId, "ic ic-xs"));

  // Restart countdown animation cleanly
  node.classList.remove("is-visible", "is-ok", "is-err");
  if (variant === "ok") node.classList.add("is-ok");
  else if (variant === "err") node.classList.add("is-err");
  void node.offsetWidth;
  node.classList.add("is-visible");

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove("is-visible"), 2450);
}

export async function copyText(value, label, btn) {
  try {
    await navigator.clipboard.writeText(value);
    toast(`Đã sao chép ${label}: ${value.length > 42 ? `${value.slice(0, 42)}…` : value}`, "ok");
    if (btn) {
      clearTimeout(Number(btn.dataset.copyTimer || 0));
      btn.classList.add("is-copied");
      btn.replaceChildren(icon("ic-check", "ic ic-xs"));
      btn.dataset.copyTimer = String(setTimeout(() => {
        btn.classList.remove("is-copied");
        btn.replaceChildren(icon("ic-copy", "ic ic-xs"));
      }, 1400));
    }
  } catch {
    toast("Không thể tự sao chép.", "err");
  }
}

export function createCopyButton(value, label, title = "Sao chép") {
  const btn = el("button", "btn-icon");
  btn.type = "button";
  btn.title = title;
  btn.dataset.action = "copy";
  btn.dataset.copyValue = value;
  btn.dataset.copyLabel = label;
  btn.setAttribute("aria-label", `${title} ${label}`);
  btn.append(icon("ic-copy", "ic ic-xs"));
  return btn;
}

export async function apiJson(path, options) {
  try {
    const res = await fetch(path, options);
    const body = await res.json().catch(() => ({}));
    return { res, body, networkError: null };
  } catch (err) {
    return { res: { ok: false, status: 0 }, body: { ok: false, error: err?.message || "Mất kết nối máy chủ." }, networkError: err };
  }
}

export function applyTheme(theme, persist = false) {
  const isDark = theme === "dark";
  document.documentElement.dataset.theme = isDark ? "dark" : "light";
  const meta = $("meta-theme-color");
  if (meta) meta.setAttribute("content", isDark ? "#060a13" : "#eaf0f8");
  const btn = $("theme-toggle-btn");
  if (btn) {
    btn.setAttribute("aria-pressed", String(isDark));
    btn.setAttribute("aria-label", isDark ? "Chuyển sang chế độ sáng" : "Chuyển sang chế độ tối");
    btn.title = isDark ? "Đang bật chế độ tối (nhấn để chuyển sáng)" : "Đang bật chế độ sáng (nhấn để chuyển tối)";
    const use = $("theme-icon")?.querySelector("use");
    if (use) use.setAttribute("href", isDark ? "#ic-sun" : "#ic-moon");
  }
  if (persist) {
    try { localStorage.setItem(THEME_KEY, isDark ? "dark" : "light"); } catch {}
  }
}

export function initTheme() {
  let initial = document.documentElement.dataset.theme || "light";
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "dark" || saved === "light") initial = saved;
    else initial = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {}
  applyTheme(initial, false);

  $("theme-toggle-btn")?.addEventListener("click", () => {
    const btn = $("theme-toggle-btn");
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    btn.classList.remove("is-flipping");
    void btn.offsetWidth;
    btn.classList.add("is-flipping");
    applyTheme(next, true);
  });

  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", (event) => {
    try {
      if (localStorage.getItem(THEME_KEY)) return;
    } catch {}
    applyTheme(event.matches ? "dark" : "light", false);
  });
}
