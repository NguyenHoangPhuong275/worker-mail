const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const counterState = new WeakMap();

function prefersReducedMotion() {
  return Boolean(window.matchMedia?.(REDUCED_MOTION_QUERY).matches);
}

/** Positions a sliding active highlight inside a segmented control or tab bar. */
export function createPillGlider(container, buttonSelector) {
  const glider = container?.querySelector(".pill-glider");
  if (!container || !glider) return { sync: () => {} };

  function sync() {
    const active = container.querySelector(`${buttonSelector}.is-active`);
    if (!active) return;
    glider.style.width = `${active.offsetWidth}px`;
    glider.style.transform = `translate3d(${active.offsetLeft}px, 0, 0)`;
    glider.classList.add("is-ready");
    container.classList.add("has-glider");
  }

  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
  ro?.observe(container);
  requestAnimationFrame(sync);
  return { sync };
}

/** Smoothly eases numeric updates on KPI counters. */
export function animateNumber(node, target, format = (n) => String(Math.round(n))) {
  if (!node) return;
  const end = Number(target) || 0;
  const prev = counterState.get(node);
  if (prev?.raf) cancelAnimationFrame(prev.raf);

  if (prefersReducedMotion() || !prev || prev.value === end) {
    node.textContent = format(end);
    counterState.set(node, { value: end, raf: 0 });
    return;
  }

  const start = prev.value;
  const duration = 360;
  const t0 = performance.now();

  function tick(now) {
    const p = Math.min(1, (now - t0) / duration);
    const current = start + (end - start) * (1 - (1 - p) ** 3);
    node.textContent = format(current);
    if (p < 1) {
      counterState.set(node, { value: current, raf: requestAnimationFrame(tick) });
    } else {
      node.textContent = format(end);
      counterState.set(node, { value: end, raf: 0 });
    }
  }

  counterState.set(node, { value: start, raf: requestAnimationFrame(tick) });
}
