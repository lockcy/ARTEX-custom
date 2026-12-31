import { tools } from './schemas.mjs';
import { assertJson, InputError, validateSchema } from './validation.mjs';
import { inspectAccount } from './account.mjs';
import { inspectIdl } from './idl.mjs';
import { inspectTransaction } from './transaction.mjs';
import { reviewSource } from './source.mjs';
import { compareObservations } from './compare.mjs';

export { tools };
const implementations = new Map([
  ['inspect_solana_account', inspectAccount], ['inspect_anchor_idl', inspectIdl],
  ['inspect_solana_transaction', inspectTransaction], ['review_solana_source', reviewSource],
  ['compare_solana_observations', compareObservations],
]);
export async function execute(name, args) {
  const tool = tools.find(tool => tool.name === name);
  if (!tool) { const error = new InputError('Unknown Solana tool'); error.code = 'UNKNOWN_TOOL'; throw error; }
  assertJson(args);
  validateSchema(tool.inputSchema, args);
  const result = implementations.get(name)(args);
  if (Buffer.byteLength(JSON.stringify(result)) > 786432) {
    const error = new Error('Result exceeds bounded output contract'); error.code = 'RESULT_LIMIT'; throw error;
  }
  return result;
}
