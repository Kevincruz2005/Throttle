import cfg from 'virtual:throttle-config';
import '../shell.js';
import { startReplay } from '../replay.js';
import { pub } from '../rpc.js';

startReplay(pub, cfg).catch((e) => { document.getElementById('rstatus').textContent = `Couldn't load the history: ${e.shortMessage ?? e.message}. Reload to try again.`; });
