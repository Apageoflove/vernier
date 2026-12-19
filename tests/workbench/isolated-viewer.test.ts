// Exercise a real embedded mesh and the renderer's input, draw and teardown paths without a GPU.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';
import { validateGlb } from '../../src/plugins/sculta-artifacts.ts';
import { parseMesh, viewer } from '../../presentation/library-viewer.ts';

/** Make a triangle with an odd number of uint16 indices and legitimate final padding. */
function triangle(extra:object={},badIndex=0) {
  const json=JSON.stringify({
    asset:{version:'2.0',extras:{sculta_version:'0.4.6',sculta_unit:'mm'}},
    scene:0,scenes:[{nodes:[0]}],nodes:[{mesh:0}],meshes:[{primitives:[{attributes:{POSITION:0},indices:1,mode:4}]}],
    buffers:[{byteLength:42}],bufferViews:[{buffer:0,byteLength:36},{buffer:0,byteOffset:36,byteLength:6}],
    accessors:[{type:'VEC3',count:3,componentType:5126,bufferView:0},{type:'SCALAR',count:3,componentType:5123,bufferView:1}],...extra
  });
  const n=Math.ceil(json.length/4)*4, start=n+28, out=new ArrayBuffer(start+44);
  const header=new Uint32Array(out,0,5);
  header.set([0x46546c67,2,out.byteLength,n,0x4e4f534a]);
  new Uint8Array(out,20,n).set(new TextEncoder().encode(json.padEnd(n)));
  new Uint32Array(out,n+20,2).set([44,0x004e4942]);
  new Float32Array(out,start,9).set([0,0,0,4,0,0,0,2,0]);
  new Uint16Array(out,start+36,3).set([badIndex,1,2]);
  return out;
}
test('decodes host-verified Sculta positions, indices and bounds, never external resources',()=>{
  const data=triangle();
  validateGlb(Buffer.from(data),'mm');
  const mesh=parseMesh(data);
  assert.deepEqual(mesh.center,[2,1,0]);
  assert.equal(mesh.parts[0].positions[3],4);
  assert.deepEqual([...mesh.parts[0].indices],[0,1,2]);
  const nonfinite=triangle();
  new Float32Array(nonfinite,nonfinite.byteLength-44,1)[0]=Infinity;
  for(const bad of [data.slice(0,-4),triangle({images:[]}),triangle({extra:{uri:'data:...'}}),triangle({},3),
    triangle({nodes:Array(129).fill({mesh:0})}),triangle({accessors:[]}),triangle({bufferViews:[{byteOffset:-1}]}),nonfinite])
    assert.throws(()=>parseMesh(bad));
});
test('only creates WebGL on demand, draws real indices, rotates, zooms and stops on cleanup',()=>{
  const draws:unknown[][]=[], poses:number[][]=[], uploads:unknown[]=[];
  let lost=false;
  const gl=new Proxy({
    canvas:null,UNSIGNED_SHORT:5123,TRIANGLES:4,
    getExtension:()=>({loseContext:()=>{lost=true;}}),
    drawElements:(...args:unknown[])=>draws.push(args),
    uniform3f:(_:unknown,...values:number[])=>poses.push(values),
    bufferData:(_:unknown,data:unknown)=>uploads.push(data)
  },{get:(obj:any,key:string)=>obj[key]??(()=>true)});
  const canvas=Object.assign(new EventTarget(),{clientWidth:512,clientHeight:384,
    getContext:(name:string)=>name==='webgl2'?gl:null,setPointerCapture:()=>{}});
  const view=viewer(canvas as unknown as HTMLCanvasElement,triangle(),()=>assert.fail());
  assert.deepEqual(draws,[[4,3,5123,0]]);
  assert.equal(uploads.length,2);
  const start=poses.at(-1);
  canvas.dispatchEvent(Object.assign(new Event('pointerdown'),{button:0,pointerId:7,clientX:1,clientY:1}));
  canvas.dispatchEvent(Object.assign(new Event('pointermove'),{pointerId:7,clientX:20,clientY:5}));
  const next=poses.at(-1);
  assert.notDeepEqual(start,next);
  canvas.dispatchEvent(Object.assign(new Event('wheel'),{deltaY:20}));
  assert.notDeepEqual(next,poses.at(-1));
  view.reset();
  assert.deepEqual(poses.at(-1),start);
  const count=draws.length;
  view.destroy();
  canvas.dispatchEvent(Object.assign(new Event('wheel'),{deltaY:45}));
  assert.equal(draws.length,count);
  assert.equal(lost,true);
  assert.throws(()=>viewer({getContext:()=>null} as unknown as HTMLCanvasElement,triangle(),()=>{}));
});

test('compiled dialog passes a host-verified GLB into WebGL only on request and releases it on exit',async t=>{
  const root=fileURLToPath(new URL('../../',import.meta.url));
  const deps=process.env.TRUTINA_UI_MODULES||join(root,'presentation','node_modules');
  const {JSDOM}=createRequire(join(deps,'entry.cjs'))('jsdom');
  const dom=new JSDOM('<body></body>',{url:'https://local.invalid/',runScripts:'outside-only',pretendToBeVisual:true});
  const w=dom.window;
  t.after(()=>w.close());
  Object.assign(w,{TextDecoder,TextEncoder});
  w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  const glb=triangle();
  validateGlb(Buffer.from(glb),'mm');
  const file={id:'mesh',jobId:'j',plugin:'sculta',format:'glb',bytes:glb.byteLength,sha256:'0'.repeat(64)};
  const job={id:'j',plugin:'sculta',state:'succeeded',profile:'desk',created:1,conversationId:'one',artifacts:['mesh']};
  let rendered=0,destroyed=false,contexts=0;
  w.HTMLCanvasElement.prototype.getContext=(type:string)=>{
    assert.equal(type,'webgl2');contexts++;
    return new Proxy({
      getExtension:()=>({loseContext:()=>{destroyed=true;}}),
      drawElements:(_:number,count:number)=>{assert.equal(count,3);rendered++;}
    },{get:(target:any,key:string)=>target[key]??(()=>true)});
  };
  w.H={api:{
    isolated:async()=>({jobs:[job],profiles:[],artifacts:[file],offline:true}),
    libraryFile:async(conversation:string,id:string)=>{
      assert.equal(conversation,'one');assert.equal(id,'mesh');
      return new Blob([glb],{type:'model/gltf-binary'});
    }
  }};
  new vm.Script(readFileSync(join(root,'workbench/isolated-plugins.js'),'utf8')).runInContext(dom.getInternalVMContext());
  w.dispatchEvent(new w.CustomEvent('trutina-library',{detail:{mode:'library',conversationId:'one'}}));
  await setImmediate();assert.equal(contexts,0);
  for(const label of ['3D 预览','右转','放大','复位','关闭预览']){
    const button=[...w.document.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
    assert.ok(button,label);button.click();await setImmediate();
  }
  assert.equal(contexts,1);assert.equal(rendered,4);assert.ok(destroyed);
  w.dispatchEvent(new w.Event('pagehide'));
});
