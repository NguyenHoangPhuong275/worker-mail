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

export function toast(msg) {
  const node = $("toast");
  node.textContent = msg;
  node.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove("is-visible"), 2400);
}

export async function copyText(value, label, btn) {
  try {
    await navigator.clipboard.writeText(value);
    toast(`Đã sao chép ${label}: ${value}`);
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
    toast("Không thể tự sao chép.");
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
  if (meta) meta.setAttribute("content", isDark ? "#090d16" : "#eef2f7");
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
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(next, true);
  });

  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", (event) => {
    try {
      if (localStorage.getItem(THEME_KEY)) return;
    } catch {}
    applyTheme(event.matches ? "dark" : "light", false);
  });
}
