// Guard the presentation templates against style attributes blocked by the workbench CSP.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const presentation=fileURLToPath(new URL('../../presentation/',import.meta.url));
const modules=resolve(process.env.TRUTINA_UI_MODULES||join(presentation,'node_modules'));
const {parse}=createRequire(join(modules,'entry.cjs'))('svelte/compiler');

/** Inspect template attributes only. Svelte represents style:property as a separate directive. */
function styleLines(source,filename){
  const {fragment}=parse(source,{modern:true,filename});
  const lines=[];
  /** Include nested snippets and control-flow branches without matching script or text contents. */
  function visit(node){
    if(!node||typeof node!=='object')return;
    if(node.type==='Attribute'&&node.name.toLowerCase()==='style'){
      lines.push(source.slice(0,node.start).split('\n').length);
    }
    for(const child of Object.values(node))visit(child);
  }
  visit(fragment);
  return lines;
}

test('the scanner distinguishes static and dynamic style attributes from directives and JavaScript',()=>{
  const source=`<script lang="ts">let style:string='red'; const label='style="color:red"';</script>
    <!-- style="ignored" -->
    <p style:color={style} data-style="ok" title={style==='red'?label:''}>{style === 'blue'}</p>
    {#if style}<div style = 'display:contents'></div>
    {:else}<span style={style}></span>{/if}
    {#snippet nested()}<div STYLE="color:red"></div>{/snippet}`;
  assert.deepEqual(styleLines(source,'sample.svelte'),[4,5,6]);
});

test('presentation components contain no inline style attributes',t=>{
  const files=readdirSync(presentation).filter(name=>name.endsWith('.svelte')).sort();
  assert.ok(files.length>0,'No Svelte components found');
  const violations=files.flatMap(name=>styleLines(readFileSync(join(presentation,name),'utf8'),name)
    .map(line=>'presentation/'+name+':'+line));
  t.diagnostic('Scanned '+files.length+' Svelte components');
  assert.deepEqual(violations,[],'Use CSS classes or Svelte style:property directives instead of style attributes');
});
