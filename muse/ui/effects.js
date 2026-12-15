const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function prefersReducedMotion() {
  return Boolean(window.matchMedia?.(REDUCED_MOTION_QUERY).matches);
}

/** DPR-aware ambient particle canvas with visibility pause, 30fps idle pacing, and celebration burst. */
export function initAmbientCanvas(canvas) {
  if (!canvas) return { burst: () => {} };
  const ctx = canvas.getContext("2d");
  if (!ctx) return { burst: () => {} };

  let width = 0;
  let height = 0;
  let rafId = 0;
  let lastTs = 0;
  let lastPointerMoveAt = 0;
  let pointer = { x: -9999, y: -9999, active: false };
  let palette = readThemePalette();

  const motes = [];
  const bursts = [];

  function readThemePalette() {
    const dark = document.documentElement.dataset.theme === "dark";
    return dark
      ? { accentRgb: "96, 165, 250", tealRgb: "45, 212, 191", baseAlpha: 0.34, linkMaxAlpha: 0.11 }
      : { accentRgb: "37, 99, 235", tealRgb: "13, 148, 136", baseAlpha: 0.22, linkMaxAlpha: 0.075 };
  }

  function targetMoteCount() {
    return width < 768 ? 8 : 16;
  }

  function spawnMote() {
    return {
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * 14,
      vy: (Math.random() - 0.5) * 10 - 3,
      r: 1.3 + Math.random() * 1.9,
      phase: Math.random() * Math.PI * 2,
      hue: Math.random() > 0.45 ? "accent" : "teal",
    };
  }

  function resize() {
    width = canvas.clientWidth || document.documentElement.clientWidth || window.innerWidth;
    height = canvas.clientHeight || document.documentElement.clientHeight || window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const desired = targetMoteCount();
    while (motes.length < desired) motes.push(spawnMote());
    if (motes.length > desired) motes.length = desired;
  }

  function drawFrame(ts) {
    rafId = 0;
    if (document.hidden || prefersReducedMotion()) {
      ctx.clearRect(0, 0, width, height);
      lastTs = 0;
      return;
    }

    // Pace ambient background at ~30fps when idle; run full 60fps during bursts or active pointer motion
    const highRate = bursts.length > 0 || (pointer.active && ts - lastPointerMoveAt < 300);
    if (lastTs && !highRate && ts - lastTs < 32) {
      rafId = requestAnimationFrame(drawFrame);
      return;
    }

    const dt = lastTs ? Math.min((ts - lastTs) / 1000, 0.05) : 0.016;
    lastTs = ts;
    ctx.clearRect(0, 0, width, height);

    const { accentRgb, tealRgb, baseAlpha, linkMaxAlpha } = palette;

    for (const m of motes) {
      m.phase += dt * 1.4;
      if (pointer.active) {
        const dx = m.x - pointer.x;
        const dy = m.y - pointer.y;
        const distSq = dx * dx + dy * dy;
        if (distSq > 1 && distSq < 22500) {
          const dist = Math.sqrt(distSq);
          const push = (1 - dist / 150) * 18 * dt;
          m.x += (dx / dist) * push;
          m.y += (dy / dist) * push;
        }
      }

      m.x += m.vx * dt;
      m.y += m.vy * dt;
      if (m.x < -12) m.x = width + 12;
      if (m.x > width + 12) m.x = -12;
      if (m.y < -12) m.y = height + 12;
      if (m.y > height + 12) m.y = -12;

      const alpha = baseAlpha * (0.65 + 0.35 * Math.sin(m.phase));
      ctx.beginPath();
      ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(${m.hue === "accent" ? accentRgb : tealRgb}, ${alpha.toFixed(3)})`;
      ctx.fill();
    }

    // Subtle constellation links between nearby motes
    ctx.lineWidth = 0.7;
    const maxDist = 135;
    const maxDistSq = maxDist * maxDist;
    for (let i = 0; i < motes.length; i++) {
      for (let j = i + 1; j < motes.length; j++) {
        const dx = motes[i].x - motes[j].x;
        const dy = motes[i].y - motes[j].y;
        const distSq = dx * dx + dy * dy;
        if (distSq < maxDistSq) {
          const lineAlpha = (1 - Math.sqrt(distSq) / maxDist) * linkMaxAlpha;
          ctx.strokeStyle = `rgba(${accentRgb}, ${lineAlpha.toFixed(3)})`;
          ctx.beginPath();
          ctx.moveTo(motes[i].x, motes[i].y);
          ctx.lineTo(motes[j].x, motes[j].y);
          ctx.stroke();
        }
      }
    }

    // Celebration burst sparks
    for (let i = bursts.length - 1; i >= 0; i--) {
      const b = bursts[i];
      b.life -= dt;
      if (b.life <= 0) {
        bursts.splice(i, 1);
        continue;
      }
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      b.vy += 120 * dt;
      const ratio = b.life / b.maxLife;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r * ratio, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(${b.rgb}, ${(ratio * 0.78).toFixed(3)})`;
      ctx.fill();
    }

    rafId = requestAnimationFrame(drawFrame);
  }

  function start() {
    if (rafId || document.hidden || prefersReducedMotion()) return;
    lastTs = 0;
    rafId = requestAnimationFrame(drawFrame);
  }

  function stop() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastTs = 0;
  }

  function burst(clientX = width * 0.65, clientY = height * 0.25) {
    if (prefersReducedMotion() || document.hidden) return;
    const colors = ["16, 185, 129", "56, 189, 248", "59, 130, 246"];
    const count = Math.min(20, 48 - bursts.length);
    for (let i = 0; i < count; i++) {
      const angle = (Math.PI * 2 * i) / Math.max(1, count) + (Math.random() - 0.5) * 0.35;
      const speed = 55 + Math.random() * 125;
      bursts.push({
        x: clientX,
        y: clientY,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 45,
        r: 2 + Math.random() * 2.2,
        life: 0.75 + Math.random() * 0.35,
        maxLife: 1.1,
        rgb: colors[i % colors.length],
      });
    }
    start();
  }

  if (typeof MutationObserver === "function") {
    new MutationObserver(() => { palette = readThemePalette(); })
      .observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }

  window.addEventListener("resize", resize, { passive: true });
  window.addEventListener("pointermove", (e) => {
    pointer = { x: e.clientX, y: e.clientY, active: true };
    lastPointerMoveAt = performance.now();
  }, { passive: true });
  window.addEventListener("pointerleave", () => { pointer.active = false; });
  document.addEventListener("visibilitychange", () => (document.hidden ? stop() : start()));
  window.matchMedia?.(REDUCED_MOTION_QUERY).addEventListener?.("change", () => {
    if (prefersReducedMotion()) {
      stop();
      ctx.clearRect(0, 0, width, height);
    } else {
      resize();
      start();
    }
  });

  resize();
  start();
  return { burst };
}

/** Tracks cursor position across .spotlight-card elements using rAF throttling. */
export function initSpotlightCards() {
  if (prefersReducedMotion()) return;
  let activeCard = null;
  let pendingEvent = null;
  let rafId = 0;

  function flush() {
    rafId = 0;
    if (!pendingEvent || !activeCard) return;
    const rect = activeCard.getBoundingClientRect();
    activeCard.style.setProperty("--mx", `${(pendingEvent.clientX - rect.left).toFixed(1)}px`);
    activeCard.style.setProperty("--my", `${(pendingEvent.clientY - rect.top).toFixed(1)}px`);
    activeCard.style.setProperty("--spot-alpha", "1");
    pendingEvent = null;
  }

  document.addEventListener("pointermove", (event) => {
    const card = event.target.closest?.(".spotlight-card") || null;
    if (activeCard && activeCard !== card) {
      activeCard.style.setProperty("--spot-alpha", "0");
    }
    activeCard = card;
    if (!card) return;
    pendingEvent = event;
    if (!rafId) rafId = requestAnimationFrame(flush);
  }, { passive: true });

  document.addEventListener("pointerleave", () => {
    if (activeCard) {
      activeCard.style.setProperty("--spot-alpha", "0");
      activeCard = null;
    }
  });
}

/** Attaches lightweight ripple feedback to buttons without wrapping markup. */
export function initButtonRipples() {
  document.addEventListener("pointerdown", (event) => {
    if (prefersReducedMotion()) return;
    const btn = event.target.closest?.(".btn:not(:disabled)");
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height);
    const ripple = document.createElement("span");
    ripple.className = "btn-ripple";
    ripple.style.width = `${size}px`;
    ripple.style.height = `${size}px`;
    ripple.style.left = `${event.clientX - rect.left}px`;
    ripple.style.top = `${event.clientY - rect.top}px`;
    btn.append(ripple);

    const cleanup = () => {
      clearTimeout(fallbackTimer);
      ripple.remove();
    };
    const fallbackTimer = setTimeout(cleanup, 600);
    ripple.addEventListener("animationend", cleanup, { once: true });
  }, { passive: true });
}

/** Controls a sliding pill highlight inside a segmented control or tab bar. */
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

/** Smoothly eases numeric text updates on KPI counters. */
const counterState = new WeakMap();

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
  const duration = 420;
  const t0 = performance.now();

  function tick(now) {
    const p = Math.min(1, (now - t0) / duration);
    const eased = 1 - (1 - p) ** 3;
    const current = start + (end - start) * eased;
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
