import {object, string, integer, array, decimal, positiveDecimal, hex, exactHex, nullable} from './validation.mjs';

export const address = object({format:{type:'string',enum:['base58check','hex21','contract20']},value:string(64,1)});
const accountAddress = object({format:{type:'string',enum:['base58check','hex21']},value:string(64,1)});
const key = object({address:accountAddress,weight:positiveDecimal});
const permission = object({id:integer(0,2147483647),threshold:positiveDecimal,keys:array(key,32,1),operations:exactHex(32)},['id','threshold','keys']);
export const permissions = object({owner:permission,active:array(permission,8),witness:nullable(permission)});
export const permissionReview = object({permissions,signers:array(accountAddress,32),permission_id:integer(0,2147483647),contract_type:integer(0,255)},['permissions']);

const values = object({owner_address:string(64,1),to_address:string(64,1),contract_address:string(64,1),amount:decimal,call_value:decimal,call_token_value:decimal,token_id:decimal,asset_name:string(128,1),data:hex(32768,true)},[]);
const contract = object({type:string(96,1),Permission_id:integer(0,2147483647),parameter:object({type_url:string(160,1),value:values},['value'])},['type','parameter']);
const rawData = object({ref_block_bytes:exactHex(2),ref_block_hash:exactHex(8),expiration:decimal,timestamp:decimal,fee_limit:decimal,data:hex(1024,true),contract:array(contract,16,1)},[]);
const ret = object({contractRet:string(64,1),fee:decimal},[]);
const rawJSON = object({txID:exactHex(32),visible:{type:'boolean'},raw_data:rawData,raw_data_hex:hex(65536),ret:array(ret,16)},['raw_data']);
const resourceReceipt = object({result:string(64,1),energy_usage:decimal,energy_fee:decimal,origin_energy_usage:decimal,energy_usage_total:decimal,net_usage:decimal,net_fee:decimal,energy_penalty_total:decimal},[]);
const transactionInfo = object({id:exactHex(32),fee:decimal,blockNumber:decimal,blockTimeStamp:decimal,result:{anyOf:[{type:'string',enum:['SUCESS','FAILED','SUCCESS']},integer(0,1)]},resMessage:hex(1024,true),receipt:resourceReceipt,contractResult:array(hex(4096,true),16)},[]);
const blockContext = object({number:decimal,timestamp:decimal,block_id:exactHex(32)},[]);
const solidContext = object({number:decimal,block_id:exactHex(32),same_chain:{type:'boolean'},view:{type:'string',enum:['solidified','latest','unknown']}},['number','view']);
export const transactionReview = object({raw_json:rawJSON,receipt:transactionInfo,block:blockContext,reference_block:blockContext,solid:solidContext,observed_at_ms:decimal},['raw_json']);

function abiParameter(depth = 0) {
  return object({name:string(96),type:string(96,1),indexed:{type:'boolean'},internalType:string(160),...(depth < 3 ? {components:array(abiParameter(depth+1),32)} : {})},['type']);
}
const abiEntry = object({type:string(32,1),name:string(96),inputs:array(abiParameter(),32),outputs:array(abiParameter(),32),stateMutability:string(32),constant:{type:'boolean'},payable:{type:'boolean'},anonymous:{type:'boolean'}},['type']);
export const parameters = {type:'object',maxProperties:64,propertyNames:{type:'string',minLength:1,maxLength:96,pattern:'^[A-Za-z][A-Za-z0-9_]*$'},additionalProperties:{anyOf:[decimal,{type:'boolean'},{type:'null'}]}};
export const sourceReview = object({files:{type:'object',minProperties:0,maxProperties:32,propertyNames:{type:'string',minLength:1,maxLength:160,pattern:'^[A-Za-z0-9_./-]+$'},additionalProperties:string(196608)},abi:array(abiEntry,128),raw_runtime_code:hex(65536,true),context:object({node_version:string(96,1),compiler_version:string(96,1),chain_parameters:parameters},[])},[]);

const view = object({kind:{type:'string',enum:['latest','solidified','unknown']},block_number:decimal,block_id:exactHex(32)},['kind']);
const account = object({address:accountAddress,balance:decimal,permissions},['address']);
export const observation = object({view,account,parameters},['view']);
export const comparison = object({before:observation,after:observation});
