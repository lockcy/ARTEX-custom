import { LIMITS, deepFreeze } from './validation.mjs';
const str = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const obj = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const arr = (items, maxItems, minItems = 0) => ({ type: 'array', items, maxItems, minItems });
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const json = { description: 'Bounded JSON data; never interpreted as code. Unsafe numbers, prototypes, accessors and forbidden keys are rejected.' };
export const publicKeySchema = str(44, { minLength: 32, pattern: '^[1-9A-HJ-NP-Za-km-z]+$', description: 'Canonical Base58 that decodes to exactly 32 bytes. No curve/PDA identity inference.' });
export const u64Schema = str(20, { pattern: '^(0|[1-9][0-9]{0,19})$', description: 'Lossless canonical decimal u64; maximum 18446744073709551615. JSON numbers are not accepted.' });
export const contextSchema = obj({
  slot: nullable(u64Schema), commitment: { enum: ['processed', 'confirmed', 'finalized', null] },
  cluster: nullable(str(80, { minLength: 1, pattern: '^[A-Za-z0-9_.:-]+$' })),
});
const accountProperties = {
  pubkey: publicKeySchema, owner: publicKeySchema, executable: { type: 'boolean' }, lamports: u64Schema,
  base64data: str(4 * Math.ceil(LIMITS.accountDataBytes / 3), { description: 'Canonical RFC 4648 padded Base64; empty allowed; at most 262144 decoded bytes.' }),
};
const accountRequired = Object.keys(accountProperties);
export const accountSchema = obj({ ...accountProperties, context: contextSchema }, [...accountRequired, 'context']);
const disc = nullable(arr({ type: 'integer', minimum: 0, maximum: 255 }, 32));
const namedEntries = arr({ type: 'object', maxProperties: 24 }, 128);
export const idlSchema = obj({
  idl: obj({
    address: publicKeySchema, name: str(128), version: str(64),
    metadata: obj({ name: str(128), version: str(64), spec: str(64), description: str(4096), address: publicKeySchema,
      repository: str(2048), contact: str(512), deployments: obj({ mainnet: publicKeySchema, devnet: publicKeySchema, testnet: publicKeySchema, localnet: publicKeySchema }), dependencies: arr(json, 64) }),
    docs: arr(str(4096), 64), instructions: namedEntries, accounts: namedEntries, types: namedEntries,
    events: namedEntries, errors: namedEntries, constants: namedEntries,
  }, ['instructions']),
}, ['idl']);
export const discriminatorSchema = disc;
const keyObject = obj({ pubkey: publicKeySchema, signer: { type: 'boolean' }, writable: { type: 'boolean' }, source: { enum: ['transaction', 'lookupTable'] } }, ['pubkey', 'signer', 'writable']);
const accountKey = { anyOf: [publicKeySchema, keyObject] };
const byteIndex = { type: 'integer', minimum: 0, maximum: 255 };
const compiledInstruction = obj({ programIdIndex: byteIndex, accounts: arr(byteIndex, 256), data: str(1400), stackHeight: nullable({ type: 'integer', minimum: 1, maximum: 64 }) }, ['programIdIndex', 'accounts', 'data']);
const parsedInstruction = obj({ programId: publicKeySchema, program: str(128), parsed: json, stackHeight: nullable({ type: 'integer', minimum: 1, maximum: 64 }) }, ['programId', 'parsed']);
const partialInstruction = obj({ programId: publicKeySchema, accounts: arr(publicKeySchema, 256), data: str(1400), stackHeight: nullable({ type: 'integer', minimum: 1, maximum: 64 }) }, ['programId', 'accounts', 'data']);
const instruction = { anyOf: [compiledInstruction, parsedInstruction, partialInstruction] };
const lookup = obj({ accountKey: publicKeySchema, writableIndexes: arr(byteIndex, 256), readonlyIndexes: arr(byteIndex, 256) }, ['accountKey', 'writableIndexes', 'readonlyIndexes']);
const header = obj({ numRequiredSignatures: byteIndex, numReadonlySignedAccounts: byteIndex, numReadonlyUnsignedAccounts: byteIndex }, ['numRequiredSignatures', 'numReadonlySignedAccounts', 'numReadonlyUnsignedAccounts']);
export const transactionSchema = obj({
  context: contextSchema,
  transaction: obj({ version: { enum: ['legacy', 0] }, signatures: arr(str(88, { minLength: 64 }), 256),
    message: obj({ accountKeys: arr(accountKey, 256), header, recentBlockhash: publicKeySchema,
      instructions: arr(instruction, 256), addressTableLookups: nullable(arr(lookup, 64)) }, ['accountKeys', 'instructions']),
    meta: nullable(obj({
      err: json, fee: u64Schema, computeUnitsConsumed: u64Schema,
      loadedAddresses: nullable(obj({ writable: arr(publicKeySchema, 256), readonly: arr(publicKeySchema, 256) }, ['writable', 'readonly'])),
      innerInstructions: nullable(arr(obj({ index: byteIndex, instructions: arr(instruction, 256) }, ['index', 'instructions']), 256)),
      preBalances: arr(u64Schema, 256), postBalances: arr(u64Schema, 256),
      logMessages: nullable(arr(str(4096), 256)), returnData: nullable(obj({ programId: publicKeySchema, data: arr(str(4096), 2, 2) }, ['programId', 'data'])),
      preTokenBalances: nullable(arr(json, 256)), postTokenBalances: nullable(arr(json, 256)), rewards: nullable(arr(json, 256)),
      status: json, costUnits: u64Schema,
    })),
  }, ['version', 'message']),
}, ['context', 'transaction']);
export const sourceSchema = obj({
  files: { type: 'object', minProperties: 1, maxProperties: LIMITS.sourceFiles,
    propertyNames: str(200, { minLength: 1, description: 'Relative labels only: .rs, .toml, .json; no absolute, drive, URL, backslash, empty or traversal segments.' }),
    additionalProperties: str(LIMITS.sourceFileBytes, { 'x-maxUtf8Bytes': LIMITS.sourceFileBytes }) },
}, ['files']);
export const snapshotSchema = obj({
  context: contextSchema, complete: { type: 'boolean', description: 'Caller assertion about the supplied account set, not independently verified.' },
  accounts: arr(obj(accountProperties, accountRequired), LIMITS.snapshotAccounts),
}, ['context', 'accounts']);
export const comparisonSchema = obj({ before: snapshotSchema, after: snapshotSchema }, ['before', 'after']);
export const tools = deepFreeze([
  { name: 'inspect_solana_account', description: 'Offline inspection of one explicit Solana account observation, lossless lamports and loader v3 metadata. No RPC, curve/PDA proof or safety verdict.', inputSchema: accountSchema },
  { name: 'inspect_anchor_idl', description: 'Check a supplied legacy/current Anchor IDL JSON for schema, declared accounts/instructions, discriminators and unknowns. Candidate declarations do not authenticate deployed behavior or security.', inputSchema: idlSchema },
  { name: 'inspect_solana_transaction', description: 'Inspect a supplied normalized legacy/v0 transaction JSON, resolve declared account indexes/loaded addresses and preserve missing or null CPI evidence. No submission, simulation or signature verification.', inputSchema: transactionSchema },
  { name: 'review_solana_source', description: 'Inspect an explicit bounded source files map as text for Solana/Anchor heuristic candidates and unknowns. No path reads, compilation, execution, exploit search or security verdict.', inputSchema: sourceSchema },
  { name: 'compare_solana_observations', description: 'Compare two caller-supplied account snapshots losslessly, reporting observed changes and slot/commitment/cluster differences without inferring chain-wide addition, finality or causality.', inputSchema: comparisonSchema },
]);
