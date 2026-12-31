import {serve} from '../../runtime/stdio.mjs';
import {tools, execute} from './tools.mjs';

await serve({name:'artex-tron',version:'0.2.0',tools,execute});
