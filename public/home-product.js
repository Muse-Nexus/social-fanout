// A native-scroll carousel: all networks remain readable without JS or animation.
(() => {
  const viewport = document.getElementById('platform-rail');
  const track = document.getElementById('platform-track');
  const toggle = document.getElementById('rotation-toggle');
  const group = track?.querySelector('.platform-group');
  if (!viewport || !track || !toggle || !group) return;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const duplicate = group.cloneNode(true);
  duplicate.setAttribute('aria-hidden', 'true');
  duplicate.setAttribute('inert', '');
  track.append(duplicate);
  let paused = reduced.matches;
  let hovering = false, focused = false, visible = true;
  let frame = 0, last = 0, remainder = 0;
  const render = () => { toggle.textContent = paused ? 'Resume rotation' : 'Pause rotation'; };
  const stop = () => { cancelAnimationFrame(frame); frame = 0; last = 0; };
  const tick = now => {
    frame = 0;
    if (paused || hovering || focused || !visible || document.hidden || reduced.matches) return;
    if (last) {
      remainder += Math.min(now - last, 50) * .032;
      const pixels = Math.floor(remainder);
      remainder -= pixels;
      viewport.scrollLeft += pixels;
      if (viewport.scrollLeft >= group.offsetWidth) viewport.scrollLeft -= group.offsetWidth;
    }
    last = now;
    frame = requestAnimationFrame(tick);
  };
  const sync = () => {
    stop();
    render();
    if (!paused && !hovering && !focused && visible && !document.hidden && !reduced.matches) frame = requestAnimationFrame(tick);
  };
  toggle.hidden = reduced.matches;
  toggle.addEventListener('click', () => { paused = !paused; sync(); });
  viewport.addEventListener('mouseenter', () => { hovering = true; sync(); });
  viewport.addEventListener('mouseleave', () => { hovering = false; sync(); });
  viewport.addEventListener('focusin', () => { focused = true; sync(); });
  viewport.addEventListener('focusout', () => { focused = false; sync(); });
  viewport.addEventListener('pointerdown', () => { paused = true; sync(); });
  viewport.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault(); paused = true; sync();
    if (event.key === 'Home') viewport.scrollLeft = 0;
    else if (event.key === 'End') viewport.scrollLeft = Math.max(0, group.offsetWidth - viewport.clientWidth);
    else viewport.scrollLeft += event.key === 'ArrowRight' ? 238 : -238;
  });
  document.addEventListener('visibilitychange', sync);
  reduced.addEventListener('change', () => { paused = reduced.matches; toggle.hidden = reduced.matches; sync(); });
  if ('IntersectionObserver' in window) {
    visible = false;
    new IntersectionObserver(entries => { visible = entries.some(entry => entry.isIntersecting); sync(); }).observe(viewport);
  }
  sync();
})();
