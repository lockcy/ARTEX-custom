import { serve } from '../../runtime/stdio.mjs';
import { tools, execute } from './tools.mjs';

const chains = ['solana', 'tron', 'cosmos', 'comet'];
const arg = process.argv[2];
if (process.argv.length !== 3 || !chains.some(chain => arg === '--chain=' + chain)) {
  process.stderr.write('CHAIN_RPC_INVALID_INSTANCE\n');
  process.exitCode = 1;
} else {
  const chain = arg.slice('--chain='.length);
  await serve({ name: 'web3-' + chain + '-rpc', version: '0.2.0', tools: tools.filter(tool => tool.name === chain + '_rpc_read'), execute });
}
