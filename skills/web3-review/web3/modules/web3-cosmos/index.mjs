import { tools } from './schemas.mjs';
import { boundedInput, validate, CosmosInputError, LIMITS } from './validation.mjs';
import { inspectProfile, inspectContract, inspectIbc } from './inspectors.mjs';
import { inspectWasm } from './wasm.mjs';
import { reviewSource } from './review.mjs';
import { compareObservations } from './compare.mjs';
export { tools, CosmosInputError, LIMITS };
const handlers = new Map([
  ['inspect_cosmos_profile', inspectProfile],
  ['inspect_cosmwasm_contract', inspectContract],
  ['inspect_wasm_artifact', inspectWasm],
  ['review_cosmos_source', reviewSource],
  ['inspect_ibc_observation', inspectIbc],
  ['compare_cosmos_observations', compareObservations]
]);
export async function execute(name, args, { signal } = {}) {
  if (signal?.aborted) throw new CosmosInputError('cancelled', '$', 'CANCELLED');
  const handler = handlers.get(name);
  if (!handler) throw new CosmosInputError('unknown tool', '$', 'UNKNOWN_TOOL');
  const input = boundedInput(args);
  validate(input, tools.find(tool => tool.name === name).inputSchema);
  const result = handler(input);
  if (Buffer.byteLength(JSON.stringify(result)) > 750000) throw new CosmosInputError('output limit exceeded', '$', 'OUTPUT_LIMIT');
  if (signal?.aborted) throw new CosmosInputError('cancelled', '$', 'CANCELLED');
  return result;
}
