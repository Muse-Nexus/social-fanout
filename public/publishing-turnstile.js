/* Progressive, local-only motion for the public publishing showcase. */
(() => {
  'use strict';
  const root = document.getElementById('publishing-turnstile');
  if (!root) return;
  const stage = root.querySelector('.turnstile-stage');
  const cards = Array.from(root.querySelectorAll('.turnstile-card'));
  const toggle = document.getElementById('turnstile-toggle');
  const previous = document.getElementById('turnstile-prev');
  const next = document.getElementById('turnstile-next');
  if (!stage || cards.length < 2 || !toggle || !previous || !next || !window.matchMedia) return;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  // A full minute per orbit gives each of twelve destinations about five seconds.
  const orbitDurationMs = 60000;
  const fullCircle = Math.PI * 2;
  const step = fullCircle / cards.length;
  let phase = 0;
  let frame = null;
  let lastTime = null;
  let explicitPause = false;
  let hovered = false;
  let focused = root.contains(document.activeElement);
  let visible = true;
  let radius = 0;
  const variables = ['--card-x', '--card-y', '--card-scale', '--card-tilt', '--card-depth'];
  const activeIndex = () => ((Math.round(-phase / step) % cards.length) + cards.length) % cards.length;
  const shouldRun = () => !reduced.matches && !explicitPause && !hovered && !focused && visible && !document.hidden;
  function render() {
    const active = activeIndex();
    cards.forEach((card, index) => {
      const angle = phase + index * step;
      const front = (Math.cos(angle) + 1) / 2;
      card.style.setProperty('--card-x', `${(Math.sin(angle) * radius).toFixed(2)}px`);
      card.style.setProperty('--card-y', `${((front - 0.5) * 24).toFixed(2)}px`);
      card.style.setProperty('--card-scale', (0.82 + front * 0.18).toFixed(3));
      card.style.setProperty('--card-tilt', `${(Math.sin(angle) * -5).toFixed(2)}deg`);
      card.style.setProperty('--card-depth', String(Math.round(front * 100) + 1));
      card.setAttribute('data-active', String(index === active));
    });
  }
  function measure() {
    const width = stage.clientWidth || root.clientWidth;
    const cardWidth = Math.max(...cards.map(card => card.offsetWidth || 0));
    // Leave room for the tilted card's corners at both edges.
    radius = Math.max(0, (width - cardWidth - 36) / 2);
    if (!reduced.matches) render();
  }
  function tick(time) {
    frame = null;
    if (!shouldRun()) { lastTime = null; return; }
    if (lastTime !== null) phase = (phase + Math.max(0, Math.min(64, time - lastTime)) * fullCircle / orbitDurationMs) % fullCircle;
    lastTime = time;
    render();
    frame = window.requestAnimationFrame(tick);
  }
  function sync() {
    const running = shouldRun();
    root.setAttribute('data-motion-state', reduced.matches ? 'reduced-motion' : running ? 'running' : 'paused');
    toggle.textContent = explicitPause ? 'Resume motion' : 'Pause motion';
    toggle.setAttribute('aria-pressed', String(explicitPause));
    [toggle, previous, next].forEach(button => { button.disabled = reduced.matches; });
    if (!running) {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = null;
      lastTime = null;
    } else if (frame === null) {
      lastTime = null;
      frame = window.requestAnimationFrame(tick);
    }
  }
  function preferenceChanged() {
    root.classList.toggle('is-enhanced', !reduced.matches);
    [toggle, previous, next].forEach(button => { button.hidden = reduced.matches; });
    if (reduced.matches) cards.forEach(card => {
      variables.forEach(name => card.style.removeProperty(name));
      card.removeAttribute('data-active');
    });
    else measure();
    sync();
  }
  function select(index) {
    if (reduced.matches) return;
    explicitPause = true;
    phase = -(((index % cards.length) + cards.length) % cards.length) * step;
    render();
    sync();
  }
  toggle.addEventListener('click', () => { explicitPause = !explicitPause; sync(); });
  previous.addEventListener('click', () => select(activeIndex() - 1));
  next.addEventListener('click', () => select(activeIndex() + 1));
  root.addEventListener('mouseenter', () => { hovered = true; sync(); });
  root.addEventListener('mouseleave', () => { hovered = false; sync(); });
  root.addEventListener('focusin', event => {
    focused = true;
    const index = cards.findIndex(card => card.contains(event.target));
    if (index >= 0 && !reduced.matches) { phase = -index * step; render(); }
    sync();
  });
  root.addEventListener('focusout', event => { focused = root.contains(event.relatedTarget); sync(); });
  root.addEventListener('keydown', event => {
    if (reduced.matches || event.altKey || event.ctrlKey || event.metaKey || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName) || event.target.isContentEditable) return;
    const keys = { ArrowLeft: () => activeIndex() - 1, ArrowRight: () => activeIndex() + 1, Home: () => 0, End: () => cards.length - 1 };
    if (!Object.prototype.hasOwnProperty.call(keys, event.key)) return;
    event.preventDefault();
    select(keys[event.key]());
  });
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('resize', measure);
  if (typeof reduced.addEventListener === 'function') reduced.addEventListener('change', preferenceChanged);
  else if (typeof reduced.addListener === 'function') reduced.addListener(preferenceChanged);
  if (typeof window.ResizeObserver === 'function') new window.ResizeObserver(measure).observe(stage);
  if (typeof window.IntersectionObserver === 'function') new window.IntersectionObserver(entries => {
    visible = entries.some(entry => entry.isIntersecting);
    sync();
  }, { threshold: 0 }).observe(root);
  preferenceChanged();
})();
