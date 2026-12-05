import cfg from 'virtual:throttle-config';
import '../shell.js';
import { pub } from '../rpc.js';
import { startPlayground } from '../playground.js';

startPlayground(pub, cfg);
