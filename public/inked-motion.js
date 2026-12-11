// Availability links reveal their destination even when motion is disabled.
(() => {
  const disclosure = document.querySelector('#open > .capability-disclosure');
  if (!disclosure) return;
  const revealFromHash = () => {
    if (window.location.hash === '#open') disclosure.open = true;
  };
  window.addEventListener('hashchange', revealFromHash);
  document.querySelectorAll('a[href="#open"]').forEach(link => {
    // Also works after someone closes the disclosure without changing the URL.
    link.addEventListener('click', () => { disclosure.open = true; });
  });
  revealFromHash();
})();

// A single parallel entrance, with visible static content as the default.
(() => {
  const field = document.querySelector('.media-field');
  if (!field || !('IntersectionObserver' in window) || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    field.classList.add('is-visible');
    observer.disconnect();
  }, { threshold: 0.12 });
  document.documentElement.classList.add('motion-ready');
  observer.observe(field);
})();
