import { ensure, ChainRpcError, fail } from './errors.mjs';
import { createHttpsTransport, parseEndpoint } from './transport.mjs';
import { keys, record, choice, integer, decimal, solAddress, solSignature, tronAddress, hexHash, cosmosAddress, pagination, validatedList } from './validation.mjs';

export const ENV_NAMES = Object.freeze({ solana: 'WEB3_SOLANA_RPC_URL', tron: 'WEB3_TRON_RPC_URL', cosmos: 'WEB3_COSMOS_RPC_URL', comet: 'WEB3_COMET_RPC_URL' });
const S = { type:'string' }, I = { type:'integer' };
const commitment = { enum:['confirmed','finalized'] };
const address = { type:'string', minLength:1, maxLength:128 };
const height = { anyOf:[{ type:'string', pattern:'^[1-9][0-9]{0,18}$' }, { type:'integer', minimum:1, maximum:Number.MAX_SAFE_INTEGER }] };
const variants = {
  solana: {
    get_balance: { address, commitment }, get_account_info: { address, commitment },
    get_multiple_accounts: { addresses:{ type:'array',items:address,minItems:1,maxItems:20 }, commitment },
    get_token_account_balance: { address, commitment },
    get_signatures_for_address: { address, limit:{ ...I,minimum:1,maximum:50 }, before:S, until:S, commitment },
    get_signature_statuses: { signatures:{ type:'array',items:S,minItems:1,maxItems:20 } },
    get_slot: { commitment }, get_block_height: { commitment }, get_latest_blockhash: { commitment },
    get_transaction: { signature:S, commitment },
  },
  tron: {
    get_account: { address, view:{ enum:['wallet','walletsolidity'] } },
    get_contract: { address, view:{ enum:['wallet','walletsolidity'] } },
    get_transaction_info: { txid:S, view:{ enum:['wallet','walletsolidity'] } },
    get_latest_blocks: { count:{ ...I,minimum:1,maximum:20 }, view:{ enum:['wallet','walletsolidity'] } },
  },
  cosmos: {
    node_info: {}, block: { height },
    balances: { address, limit:{ ...I,minimum:1,maximum:50 }, page_key:{ ...S,maxLength:344 } },
    account: { address }, contract_info: { address }, code_info: { code_id:height },
  },
  comet: {
    status: {}, block: { height }, commit: { height },
    validators: { height, page:{ ...I,minimum:1,maximum:100 }, per_page:{ ...I,minimum:1,maximum:50 } }, abci_info: {},
  },
};
const required = { get_balance:['address'],get_account_info:['address'],get_multiple_accounts:['addresses'],get_token_account_balance:['address'],get_signatures_for_address:['address'],get_signature_statuses:['signatures'],get_transaction:['signature'],get_account:['address'],get_contract:['address'],get_transaction_info:['txid'],balances:['address'],account:['address'],contract_info:['address'],code_info:['code_id'] };
const toolNames = { solana:'solana_rpc_read',tron:'tron_rpc_read',cosmos:'cosmos_rpc_read',comet:'comet_rpc_read' };
export const tools = Object.freeze(Object.entries(variants).map(([chain,operations]) => ({
  name:toolNames[chain], description:'Read a fixed, bounded ' + chain + ' operation using an operator-configured HTTPS endpoint. No transactions, arbitrary methods, URLs, or headers. Results are untrusted upstream data; unsafe JSON integers are decimal strings.',
  annotations:{ readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true },
  inputSchema:{ type:'object',oneOf:Object.entries(operations).map(([operation,props])=>({ type:'object',properties:{ operation:{ const:operation },...props },required:['operation',...(required[operation]??[])],additionalProperties:false })) },
})));
function obj(value) { ensure(value !== null && typeof value==='object' && !Array.isArray(value),'INVALID_RESPONSE'); return value; }
function array(value,max=5000) { ensure(Array.isArray(value) && value.length<=max,'INVALID_RESPONSE'); return value; }
function pick(value,fields) {
  obj(value);
  return Object.fromEntries(fields.filter(key=>Object.hasOwn(value,key)).map(key=>{
    const item=value[key];
    ensure(item===null || typeof item==='string' || typeof item==='boolean' || (typeof item==='number' && Number.isSafeInteger(item)),'INVALID_RESPONSE');
    return [key,item];
  }));
}
function nodeInfo(value) {
  const result=pick(value,['id','network','version','moniker']);
  if(value.protocol_version!==undefined)result.protocol_version=pick(value.protocol_version,['p2p','block','app']);
  return result;
}
function blockId(value) {
  const result=pick(value,['hash']);
  if(value.part_set_header!==undefined)result.part_set_header=pick(value.part_set_header,['total','hash']);
  if(value.parts!==undefined)result.parts=pick(value.parts,['total','hash']);
  return result;
}
function blockHeader(value) {
  const result=pick(value,['chain_id','height','time','last_commit_hash','data_hash','validators_hash','next_validators_hash','consensus_hash','app_hash','last_results_hash','evidence_hash','proposer_address']);
  if(value.version!==undefined)result.version=pick(value.version,['block','app']);
  if(value.last_block_id!==undefined)result.last_block_id=blockId(value.last_block_id);
  numeric(has(value,'height'));
  return result;
}
function has(value,key) { obj(value); ensure(Object.hasOwn(value,key),'INVALID_RESPONSE'); return value[key]; }
function numeric(value) { ensure((typeof value==='number' && Number.isSafeInteger(value)) || (typeof value==='string' && /^-?[0-9]{1,80}$/.test(value)),'INVALID_RESPONSE'); return value; }
function rpc(raw) {
  obj(raw); ensure(raw.jsonrpc==='2.0' && raw.id===1,'INVALID_RESPONSE');
  if (Object.hasOwn(raw,'error')) { obj(raw.error); fail('UPSTREAM_ERROR'); }
  return has(raw,'result');
}
function rpcPlan(method,params) { return { method:'POST',path:'/',body:{jsonrpc:'2.0',id:1,method,params} }; }
function solanaPlan(args) {
  const config = () => ({ commitment:choice(args.commitment,['confirmed','finalized'],'finalized') });
  const operation = args.operation;
  switch(operation) {
    case 'get_balance': return rpcPlan('getBalance',[solAddress(args.address),config()]);
    case 'get_account_info': return rpcPlan('getAccountInfo',[solAddress(args.address),{...config(),encoding:'base64',dataSlice:{offset:0,length:0}}]);
    case 'get_multiple_accounts': {
      const addresses = validatedList(args.addresses,1,20,solAddress); ensure(new Set(addresses).size===addresses.length);
      args.addresses = addresses;
      return rpcPlan('getMultipleAccounts',[addresses,{...config(),encoding:'base64',dataSlice:{offset:0,length:0}}]);
    }
    case 'get_token_account_balance': return rpcPlan('getTokenAccountBalance',[solAddress(args.address),config()]);
    case 'get_signatures_for_address': {
      const options = {...config(),limit:integer(args.limit,1,50,20)};
      if(args.before!==undefined) options.before=solSignature(args.before);
      if(args.until!==undefined) options.until=solSignature(args.until);
      return rpcPlan('getSignaturesForAddress',[solAddress(args.address),options]);
    }
    case 'get_signature_statuses': {
      const signatures=validatedList(args.signatures,1,20,solSignature); ensure(new Set(signatures).size===signatures.length);
      args.signatures = signatures;
      return rpcPlan('getSignatureStatuses',[signatures,{searchTransactionHistory:false}]);
    }
    case 'get_slot': return rpcPlan('getSlot',[config()]);
    case 'get_block_height': return rpcPlan('getBlockHeight',[config()]);
    case 'get_latest_blockhash': return rpcPlan('getLatestBlockhash',[config()]);
    case 'get_transaction': return rpcPlan('getTransaction',[solSignature(args.signature),{...config(),encoding:'json',maxSupportedTransactionVersion:0}]);
    default: fail('INVALID_ARGUMENT');
  }
}
function tronPlan(args) {
  const view = choice(args.view,['wallet','walletsolidity'],'walletsolidity');
  switch(args.operation) {
    case 'get_account': return {method:'POST',path:'/'+view+'/getaccount',body:{address:tronAddress(args.address),visible:false}};
    case 'get_contract': return {method:'POST',path:'/'+view+'/getcontract',body:{value:tronAddress(args.address),visible:false}};
    case 'get_transaction_info': return {method:'POST',path:'/'+view+'/gettransactioninfobyid',body:{value:hexHash(args.txid)}};
    case 'get_latest_blocks': return {method:'POST',path:'/'+view+'/getblockbylatestnum',body:{num:integer(args.count,1,20,1)}};
    default: fail('INVALID_ARGUMENT');
  }
}
function cosmosPlan(args) {
  switch(args.operation) {
    case 'node_info': return {method:'GET',path:'/cosmos/base/tendermint/v1beta1/node_info'};
    case 'block': return {method:'GET',path:'/cosmos/base/tendermint/v1beta1/blocks/'+(args.height===undefined?'latest':decimal(args.height,{min:1n}))};
    case 'balances': return {method:'GET',path:'/cosmos/bank/v1beta1/balances/'+encodeURIComponent(cosmosAddress(args.address))+'?'+pagination(args)};
    case 'account': return {method:'GET',path:'/cosmos/auth/v1beta1/accounts/'+encodeURIComponent(cosmosAddress(args.address))};
    case 'contract_info': return {method:'GET',path:'/cosmwasm/wasm/v1/contract/'+encodeURIComponent(cosmosAddress(args.address))};
    case 'code_info': return {method:'GET',path:'/cosmwasm/wasm/v1/code/'+decimal(args.code_id,{min:1n})};
    default: fail('INVALID_ARGUMENT');
  }
}
function cometPlan(args) {
  const params = {};
  if(args.height!==undefined) params.height=decimal(args.height,{min:1n});
  if(args.operation==='validators') { params.page=String(integer(args.page,1,100,1)); params.per_page=String(integer(args.per_page,1,50,20)); }
  return rpcPlan(args.operation,params);
}
export function buildReadPlan(name,args) {
  ensure(typeof name==='string');
  const chain=Object.keys(toolNames).find(key=>toolNames[key]===name); ensure(chain);
  record(args); ensure(Object.hasOwn(args,'operation') && typeof args.operation==='string' && Object.hasOwn(variants[chain],args.operation));
  keys(args,['operation',...Object.keys(variants[chain][args.operation])],['operation',...(required[args.operation]??[])]);
  const clean = Object.fromEntries(Object.entries(args));
  const plan=({solana:solanaPlan,tron:tronPlan,cosmos:cosmosPlan,comet:cometPlan})[chain](clean);
  return {chain,operation:clean.operation,plan,args:Object.freeze(clean)};
}
function solAccount(value) {
  if(value===null) return null;
  obj(value); for(const field of ['lamports','rentEpoch','space']) if(Object.hasOwn(value,field)) numeric(value[field]);
  ensure(typeof value.owner==='string' && typeof value.executable==='boolean' && Object.hasOwn(value,'lamports'),'INVALID_RESPONSE');
  return pick(value,['lamports','owner','executable','rentEpoch','space']);
}
function solResult(operation,result,args) {
  if(['get_slot','get_block_height'].includes(operation)) return numeric(result);
  if(operation==='get_signatures_for_address') return array(result,args.limit??20).map(item=>{
    ensure(typeof item.signature==='string','INVALID_RESPONSE'); numeric(item.slot);
    return {...pick(item,['signature','slot','blockTime','confirmationStatus']),success:item.err===null};
  });
  if(operation==='get_transaction') {
    if(result===null) return null;
    const meta=obj(has(result,'meta')); numeric(has(result,'slot')); numeric(has(meta,'fee'));
    const projection={...pick(meta,['fee','computeUnitsConsumed']),success:meta.err===null};
    for(const field of ['preBalances','postBalances'])if(meta[field]!==undefined)projection[field]=array(meta[field],256).map(numeric);
    return {...pick(result,['slot','blockTime','version']),meta:projection};
  }
  const context=obj(has(result,'context')); numeric(has(context,'slot')); const value=has(result,'value');
  const out={context:pick(context,['slot','apiVersion'])};
  if(operation==='get_balance') out.value=numeric(value);
  else if(operation==='get_account_info') out.value=solAccount(value);
  else if(operation==='get_multiple_accounts') { array(value,20); ensure(value.length===args.addresses.length,'INVALID_RESPONSE'); out.value=value.map(solAccount); }
  else if(operation==='get_signature_statuses') {
    array(value,20); ensure(value.length===args.signatures.length,'INVALID_RESPONSE');
    out.value=value.map(item=>{if(item===null)return null; numeric(has(item,'slot')); return {...pick(item,['slot','confirmations','confirmationStatus']),success:item.err===null};});
  } else if(operation==='get_token_account_balance') {
    ensure(typeof value?.amount==='string' && /^[0-9]+$/.test(value.amount) && Number.isInteger(value.decimals) && value.decimals>=0 && value.decimals<=255,'INVALID_RESPONSE');
    out.value=pick(value,['amount','decimals','uiAmountString']);
  } else if(operation==='get_latest_blockhash') { ensure(typeof value?.blockhash==='string','INVALID_RESPONSE'); numeric(has(value,'lastValidBlockHeight')); out.value=pick(value,['blockhash','lastValidBlockHeight']); }
  else fail('INVALID_RESPONSE');
  return out;
}
function tronResult(operation,raw,args) {
  obj(raw); if(Object.hasOwn(raw,'Error') || Object.hasOwn(raw,'error') || raw.result?.result===false) fail('UPSTREAM_ERROR');
  if(operation==='get_account') {
    if(Object.keys(raw).length)ensure(typeof raw.address==='string','INVALID_RESPONSE');
    if(raw.balance!==undefined)numeric(raw.balance);
    return pick(raw,['address','balance','create_time','latest_opration_time','latest_consume_time','latest_consume_free_time','allowance','acquired_delegated_frozenV2_balance_for_bandwidth','acquired_delegated_frozenV2_balance_for_energy','delegated_frozenV2_balance_for_bandwidth','delegated_frozenV2_balance_for_energy']);
  }
  if(operation==='get_contract') {
    if(Object.keys(raw).length===0) return {};
    ensure(typeof raw.contract_address==='string','INVALID_RESPONSE');
    return pick(raw,['contract_address','origin_address','consume_user_resource_percent','origin_energy_limit','code_hash','trx_hash','version']);
  }
  if(operation==='get_transaction_info') {
    if(Object.keys(raw).length===0)return {};
    ensure(typeof raw.id==='string','INVALID_RESPONSE');
    return {...pick(raw,['id','fee','blockNumber','blockTimeStamp','result','withdraw_amount','unfreeze_amount','exchange_received_amount','exchange_inject_another_amount','exchange_withdraw_another_amount']),...(raw.receipt?{receipt:pick(raw.receipt,['energy_usage','energy_fee','origin_energy_usage','energy_usage_total','net_usage','net_fee','result','energy_penalty_total'])}:{})};
  }
  return {block:array(has(raw,'block'),args.count??1).map(block=>{
    const header=obj(has(block,'block_header')), data=obj(has(header,'raw_data')); numeric(has(data,'number'));
    ensure(typeof block.blockID==='string','INVALID_RESPONSE');
    return {blockID:block.blockID,block_header:{raw_data:pick(data,['number','timestamp','parentHash','witness_address','version','txTrieRoot'])},transaction_count:block.transactions===undefined?0:array(block.transactions,5000).length};
  })};
}
function cosmosResult(operation,raw,args) {
  obj(raw); if(Object.hasOwn(raw,'code') || Object.hasOwn(raw,'error')) fail('UPSTREAM_ERROR');
  if(operation==='node_info') {
    const info=obj(has(raw,'default_node_info')), app=obj(has(raw,'application_version'));
    return {default_node_info:nodeInfo(info),application_version:pick(app,['name','app_name','version','git_commit','go_version','cosmos_sdk_version'])};
  }
  if(operation==='block') {
    const block=obj(has(raw,'block')), header=obj(has(block,'header'));
    return {block_id:pick(has(raw,'block_id'),['hash']),block:{header:blockHeader(header),transaction_count:block.data?.txs==null?0:array(block.data.txs,5000).length}};
  }
  if(operation==='balances') {
    const balances=array(has(raw,'balances'),args.limit??20).map(item=>{ensure(typeof item.denom==='string' && typeof item.amount==='string' && /^[0-9]+$/.test(item.amount),'INVALID_RESPONSE'); return pick(item,['denom','amount']);});
    const page=obj(has(raw,'pagination')); ensure(page.next_key===null || typeof page.next_key==='string','INVALID_RESPONSE');
    return {balances,pagination:pick(page,['next_key','total'])};
  }
  if(operation==='account') {
    const account=obj(has(raw,'account')); const base=account.base_account??account.base_vesting_account?.base_account??account;
    obj(base); ensure(typeof base.address==='string' && (account['@type']===undefined || typeof account['@type']==='string'),'INVALID_RESPONSE');
    return {type:account['@type']??null,base_account:pick(base,['address','account_number','sequence'])};
  }
  if(operation==='contract_info') {
    ensure(typeof raw.address==='string','INVALID_RESPONSE');
    return {address:raw.address,contract_info:pick(has(raw,'contract_info'),['code_id','creator','admin','ibc_port_id'])};
  }
  return {code_info:pick(has(raw,'code_info'),['code_id','creator','data_hash'])};
}
function cometResult(operation,result,args) {
  obj(result);
  if(operation==='status') return {node_info:nodeInfo(has(result,'node_info')),sync_info:pick(has(result,'sync_info'),['latest_block_hash','latest_app_hash','latest_block_height','latest_block_time','earliest_block_hash','earliest_app_hash','earliest_block_height','earliest_block_time','catching_up']),validator_info:pick(has(result,'validator_info'),['address','voting_power'])};
  if(operation==='block') {
    const block=obj(has(result,'block')); return {block_id:pick(has(result,'block_id'),['hash']),block:{header:blockHeader(has(block,'header')),transaction_count:block.data?.txs==null?0:array(block.data.txs,5000).length}};
  }
  if(operation==='commit') {
    const signed=obj(has(result,'signed_header'));
    ensure(typeof result.canonical==='boolean','INVALID_RESPONSE');
    return {signed_header:{header:blockHeader(has(signed,'header')),commit:{...pick(has(signed,'commit'),['height','round']),block_id:blockId(has(signed.commit,'block_id'))}},canonical:has(result,'canonical')};
  }
  if(operation==='validators') return {...pick(result,['block_height','count','total']),validators:array(has(result,'validators'),args.per_page??20).map(item=>pick(item,['address','voting_power','proposer_priority']))};
  return {response:pick(has(result,'response'),['data','version','app_version','last_block_height','last_block_app_hash'])};
}
function boundedOutput(value) {
  let nodes=0;
  function walk(item,depth) {
    ensure(depth<=24 && ++nodes<=40000,'RESPONSE_LIMIT');
    if(item===null || ['string','boolean'].includes(typeof item))return;
    if(typeof item==='number') { ensure(Number.isSafeInteger(item),'INVALID_RESPONSE'); return; }
    ensure(typeof item==='object','INVALID_RESPONSE');
    for(const value of Object.values(item))walk(value,depth+1);
  }
  walk(value,0); ensure(Buffer.byteLength(JSON.stringify(value))<=700000,'RESPONSE_LIMIT'); return value;
}
export function createExecutor({ env=process.env, transport=createHttpsTransport() }={}) {
  let active=0;
  return async function execute(name,args,{ signal }={}) {
    // Every user field is validated before reading config, resolving DNS or
    // invoking the injected trusted transport.
    const started = performance.now();
    const {chain,operation,plan,args:validated}=buildReadPlan(name,args);
    if(signal?.aborted)fail('TIMEOUT');
    const endpoint=parseEndpoint(env[ENV_NAMES[chain]]);
    ensure(active<4,'BUSY'); active++;
    try {
      const raw=await transport(endpoint,plan,{signal});
      if(signal?.aborted)fail('TIMEOUT');
      const result=chain==='solana'||chain==='comet'?rpc(raw):raw;
      const data=({solana:solResult,tron:tronResult,cosmos:cosmosResult,comet:cometResult})[chain](operation,result,validated);
      const output=boundedOutput({chain,operation,read_only:true,data});
      if(signal?.aborted || performance.now()-started>=15000)fail('TIMEOUT');
      return output;
    } catch(error) { throw error instanceof ChainRpcError?error:new ChainRpcError('TRANSPORT'); }
    finally { active--; }
  };
}
export const execute = createExecutor();
