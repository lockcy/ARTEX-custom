// Exact rational arithmetic: no floating point is used for financial values.
const gcd = (a,b) => { a=a<0n?-a:a; while(b){[a,b]=[b,a%b]} return a || 1n };
class Q {
  constructor(n,d=1n){ if(d<=0n) throw Error('invalid denominator'); const g=gcd(n,d); this.n=n/g; this.d=d/g }
  add(b){return new Q(this.n*b.d+b.n*this.d,this.d*b.d)}
  sub(b){return new Q(this.n*b.d-b.n*this.d,this.d*b.d)}
  mul(b){return new Q(this.n*b.n,this.d*b.d)}
  div(b){if(b.n<=0n) throw Error('division by zero');return new Q(this.n*b.d,this.d*b.n)}
  fmt(){let n=this.n; const sign=n<0n?'-':''; if(n<0n)n=-n; const scaled=n*100000000n; let v=scaled/this.d; if((scaled%this.d)*2n>=this.d)v++; if(v===0n)return '0.00000000'; return sign+(v/100000000n)+'.'+String(v%100000000n).padStart(8,'0')}
}
const ZERO=new Q(0n);
function decimal(v,field){
 if(typeof v!=='string'|| !/^(0|[1-9][0-9]{0,17})(\.[0-9]{1,18})?$/.test(v)) throw Error(field+' must be a nonnegative decimal string (up to 18 integer and 18 fractional digits)');
 const [a,b='']=v.split('.'); return new Q(BigInt(a+b),10n**BigInt(b.length));
}
function obj(v,name){if(!v||typeof v!=='object'||Array.isArray(v))throw Error(name+' must be an object');return v}
function keys(v, allowed, name){for(const k of Object.keys(v))if(!allowed.includes(k))throw Error(name+' has unknown field '+k)}
function id(v,name){if(typeof v!=='string'|| !/^[A-Za-z0-9._-]{1,32}$/.test(v))throw Error(name+' must be 1-32 ASCII letters, digits, dot, underscore or hyphen');return v}
export function simulate(input){
 obj(input,'input'); keys(input,['assets','path'],'input');
 if(!Array.isArray(input.assets)||input.assets.length<1||input.assets.length>32)throw Error('assets must contain 1-32 items');
 const seen=new Set(); const assets=input.assets.map((x,i)=>{obj(x,'asset');keys(x,['symbol','collateral','debt','price','liquidationThreshold'],'asset');const symbol=id(x.symbol,'symbol');if(seen.has(symbol))throw Error('duplicate symbol');seen.add(symbol);const collateral=decimal(x.collateral,'collateral'),debt=decimal(x.debt,'debt'),price=decimal(x.price,'price'),lt=decimal(x.liquidationThreshold,'liquidationThreshold');if(lt.n>lt.d)throw Error('liquidationThreshold must be between 0 and 1');return {symbol,collateral,debt,price,lt}});
 if(!Array.isArray(input.path)||input.path.length>128)throw Error('path must be an array of at most 128 steps');
 const evaluate=(prices)=>{let collateral=ZERO,debt=ZERO,adjusted=ZERO;for(const a of assets){const p=prices[a.symbol];collateral=collateral.add(a.collateral.mul(p));debt=debt.add(a.debt.mul(p));adjusted=adjusted.add(a.collateral.mul(p).mul(a.lt))}return {collateralValue:collateral.fmt(),debtValue:debt.fmt(),adjustedCollateralValue:adjusted.fmt(),netValue:collateral.sub(debt).fmt(),healthFactor:debt.n===0n?null:adjusted.div(debt).fmt(),liquidatable:debt.n!==0n && adjusted.n*debt.d<debt.n*adjusted.d, _adjusted:adjusted,_debt:debt}};
 const initialPrices=Object.assign(Object.create(null),Object.fromEntries(assets.map(a=>[a.symbol,a.price])));const base=evaluate(initialPrices);
 // Solve A_other + collateral*LT*p = D_other + debt*p, holding other prices fixed.
 const thresholds=assets.map(a=>{const coefficient=a.collateral.mul(a.lt).sub(a.debt);const otherAdjusted=base._adjusted.sub(a.collateral.mul(a.price).mul(a.lt));const otherDebt=base._debt.sub(a.debt.mul(a.price));const numerator=otherDebt.sub(otherAdjusted);let status,price=null,boundary=null;
 if(coefficient.n===0n){status=numerator.n===0n?'all_prices_at_boundary':'no_boundary'}
 else {const positiveDen=new Q(coefficient.n<0n?-coefficient.n:coefficient.n,coefficient.d);const result=(coefficient.n<0n?new Q(-numerator.n,numerator.d):numerator).div(positiveDen);if(result.n<0n)status='no_nonnegative_boundary';else {boundary=result;status=result.n===0n&&coefficient.n>0n?'boundary_no_dangerous_nonnegative_side':'boundary';price=result.fmt()}}
 const output={symbol:a.symbol,status,price,liquidationSide:status==='boundary'?(coefficient.n>0n?'below':'above'):'none'};
 if(boundary && otherDebt.add(a.debt.mul(boundary)).n===0n)output.caveat='Debt value at this equality is zero; health factor is undefined and the model does not mark it liquidatable. The equality does not establish actual liquidation.';
 return output; });
 const clean=({ _adjusted,_debt,...rest})=>rest;
 const path=input.path.map((step,i)=>{obj(step,'path step');keys(step,['label','prices'],'path step');if(typeof step.label!=='string'||step.label.length<1||step.label.length>80)throw Error('path label must contain 1-80 characters');obj(step.prices,'prices');const provided=Object.keys(step.prices);if(provided.length!==assets.length||provided.some(k=>!seen.has(k)))throw Error('each path step must provide exactly all asset prices');const prices=Object.assign(Object.create(null),Object.fromEntries(assets.map(a=>[a.symbol,decimal(step.prices[a.symbol],'price')])));return {label:step.label,...clean(evaluate(prices))}});
 return {modelAssumptions: ['Offline hypothetical simulation using only user-provided asset prices and positions; no market or on-chain verification.', 'No transactions are executed. No interest, fees, slippage, liquidity, liquidation penalties or oracle effects are modeled.', 'Path steps are independent snapshots with fixed positions; thresholds vary one asset price while other prices remain fixed.', 'At any equality where debt value is zero, health factor is undefined and the model does not mark the position liquidatable; equality does not establish actual liquidation.', 'Results are estimates under these assumptions, not actual liquidation prices.'],baseline:clean(base),path,liquidationThresholds:thresholds};
}
