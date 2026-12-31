const messages = Object.freeze({
  INVALID_ARGUMENT: 'Invalid chain RPC arguments',
  ENDPOINT_CONFIG: 'Chain RPC endpoint is missing or invalid',
  DNS_REJECTED: 'Chain RPC DNS address policy rejected the endpoint',
  TRANSPORT: 'Chain RPC HTTPS transport failed',
  TIMEOUT: 'Chain RPC request exceeded the overall deadline',
  RESPONSE_LIMIT: 'Chain RPC response exceeds a resource limit',
  HTTP_STATUS: 'Chain RPC returned an unsuccessful HTTP status',
  INVALID_RESPONSE: 'Chain RPC returned an invalid JSON response structure',
  UPSTREAM_ERROR: 'Chain RPC upstream rejected the read operation',
  BUSY: 'Chain RPC concurrency limit reached',
});
export class ChainRpcError extends Error {
  constructor(code) {
    super(messages[code] ?? messages.TRANSPORT);
    this.name = 'ChainRpcError';
    this.code = Object.hasOwn(messages, code) ? code : 'TRANSPORT';
  }
}
export function fail(code) { throw new ChainRpcError(code); }
export function ensure(condition, code = 'INVALID_ARGUMENT') { if (!condition) fail(code); }
