import path from 'node:path';
import { GatewayError } from './transport.mjs';
export function registryPath(argv,env=process.env) {
  if(!argv.length) {if(typeof env.WEB3_REGISTRY_FILE!=='string'||!path.isAbsolute(env.WEB3_REGISTRY_FILE))throw new GatewayError('REGISTRY_CONFIG','An absolute registry path is required.');return env.WEB3_REGISTRY_FILE;}
  if(argv.length!==2||argv[0]!=='--registry'||typeof argv[1]!=='string'||!path.isAbsolute(argv[1])||argv[1].includes('\0'))throw new GatewayError('REGISTRY_CONFIG','Use --registry with one absolute administrator-owned path.');
  if(env.WEB3_REGISTRY_FILE&&path.resolve(env.WEB3_REGISTRY_FILE)!==path.resolve(argv[1]))throw new GatewayError('REGISTRY_CONFLICT','Conflicting registry configuration.');
  return argv[1];
}
