(() => {
  const disclosure = document.getElementById('workflow-demo');
  const video = document.getElementById('workflow-demo-video');
  if (!disclosure || !video) return;
  video.addEventListener('play', () => {
    const motion = document.getElementById('turnstile-toggle');
    if (motion && !motion.disabled && motion.getAttribute('aria-pressed') === 'false') motion.click();
  });
  disclosure.addEventListener('toggle', () => { if (!disclosure.open) video.pause(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) video.pause(); });
})();
