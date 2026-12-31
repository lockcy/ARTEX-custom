import { serve } from '../../runtime/stdio.mjs';
import { tools, execute } from './index.mjs';
await serve({ name: 'artex-cosmos', version: '0.2.0', tools, execute });
