import {readFileSync} from 'node:fs';
import {DEFINITIONS} from './module-definitions.mjs';
const manifest=JSON.parse(readFileSync(new URL('../config/tool-manifest.json',import.meta.url),'utf8'));
const advisoryScope='Metadata and schemas describe intent only; current hosts do not uniformly enforce scope or policy. No host hard-policy support is claimed.';
export function catalog() {
  const modules=DEFINITIONS.map(def=>{
    const supplied=manifest.modules.find(m=>m.id===def.id);
    if(!supplied||supplied.entry!==def.entry||JSON.stringify(supplied.tools.map(t=>t.raw).sort())!==JSON.stringify([...def.rawTools].sort()))throw Error('Catalog source/manifest mismatch.');
    const {rawTools,...meta}=def;
    return {...meta,tools:supplied.tools.map(t=>({...t,moduleId:def.id,fullName:'mcp__'+def.id+'__'+t.raw})),advisoryScope};
  });
  return {version:2,kind:'artex-web3-catalog',moduleCount:modules.length,toolCount:modules.reduce((n,m)=>n+m.tools.length,0),defaultModuleCount:modules.filter(m=>m.defaultEnabled).length,provenance:manifest.provenance,advisoryScope,modules};
}
