import cfg from 'virtual:throttle-config';
import '../shell.js';
import { pub } from '../rpc.js';
import { startHero } from '../hero.js';
import { startPlayground } from '../playground.js';

startHero(pub, cfg);
startPlayground(pub, cfg);
