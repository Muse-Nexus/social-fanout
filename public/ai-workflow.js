// Decorative workflow, never an AI request, account connection, or publish action.
(() => {
  const root = document.querySelector('.ai-workflow');
  const toggle = document.getElementById('workflow-toggle');
  if (!root || !toggle) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let paused = false, visible = false;
  const sync = () => {
    root.classList.toggle('workflow-running', visible && !paused && !reduced.matches && !document.hidden);
    toggle.hidden = reduced.matches;
    toggle.textContent = paused ? 'Resume preview' : 'Pause preview';
  };
  toggle.addEventListener('click', () => { paused = !paused; sync(); });
  reduced.addEventListener('change', sync);
  document.addEventListener('visibilitychange', sync);
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(entries => { visible = entries.some(entry => entry.isIntersecting); sync(); }).observe(root);
  } else { visible = true; }
  sync();
})();
