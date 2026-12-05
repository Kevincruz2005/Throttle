import cfg from 'virtual:throttle-config';
import '../shell.js';
import { startLauncher } from '../launcher.js';
import { startOwner } from '../owner.js';
import { pub } from '../rpc.js';
import { createWallet } from '../wallet.js';

// tabs: Owner / Launch a mandate; #owner and #launcher (old links) open the matching tab
const tabs = [...document.querySelectorAll('[role="tab"]')];
function select(tab, focus) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', on); t.tabIndex = on ? 0 : -1;
    document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
  }
  if (focus) tab.focus();
}
tabs.forEach((t, i) => {
  t.onclick = () => { select(t); history.replaceState(null, '', `#${t.getAttribute('aria-controls')}`); };
  t.onkeydown = (e) => { const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key]; if (d) select(tabs[(i + d + tabs.length) % tabs.length], true); };
});
select(tabs.find((t) => `#${t.getAttribute('aria-controls')}` === location.hash) ?? tabs[0]);

const wallet = createWallet(pub, cfg);
startOwner(pub, cfg, wallet);
startLauncher(pub, cfg, wallet);
