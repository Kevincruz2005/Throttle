// Every page: the colour-theme toggle (remembered) and Copy buttons.
const root = document.documentElement, btn = document.getElementById('theme');
const dark = () => (root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches);
const label = () => { btn.textContent = dark() ? 'Light' : 'Dark'; btn.setAttribute('aria-label', `Switch to the ${dark() ? 'light' : 'dark'} theme`); };
label();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', label);
btn.addEventListener('click', () => {
  root.dataset.theme = dark() ? 'light' : 'dark';
  try { localStorage.setItem('throttle.theme', root.dataset.theme); } catch { /* private mode: not remembered */ }
  label();
  dispatchEvent(new Event('themechange'));
});
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Copied'; } catch { b.textContent = 'Select and copy'; }
  setTimeout(() => { b.textContent = 'Copy'; }, 1600);
});
