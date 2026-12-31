import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {serve} from './transport.js';

class Output extends EventEmitter {constructor(block=false){super();this.values=[];this.block=block} write(s){this.values.push(JSON.parse(s));return !this.block}}
test('fragment and byte limits discard only the offending line',async()=>{
 async function* source(){yield Buffer.from('{"a":');yield Buffer.from('1');yield Buffer.from('}');yield Buffer.from('\n{"b":1}\n');yield Buffer.from('123456789012345678901\n{"c":2}\n')}
 const out=new Output();await serve(source(),out,x=>x,{maxBytes:20,maxFragments:2});assert.equal(out.values.length,4);assert.equal(out.values[0].error.code,-32600);assert.deepEqual(out.values[1],{b:1});assert.equal(out.values[2].error.code,-32600);assert.deepEqual(out.values[3],{c:2});
});
test('backpressure pauses same chunk until drain then resumes in order',async()=>{
 const out=new Output(true);const seen=[];async function* source(){yield Buffer.from('{"i":1}\n{"i":2}\n')}
 const done=serve(source(),out,x=>{seen.push(x.i);return x});await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(seen,[1]);assert.equal(out.values.length,1);out.block=false;out.emit('drain');await done;assert.deepEqual(seen,[1,2]);assert.deepEqual(out.values,[{i:1},{i:2}]);
});
