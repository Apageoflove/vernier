import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {generationSpace,checkBuildSpace} from './generation-space.mjs'
const bsize=131072n,files=[{name:'a/b/c',size:1},{name:'a/b/d',size:131073},{name:'a/e',size:0}]
test('allocation estimate includes ancestor directories once and rounds up every small file',()=>{
 const low=generationSpace(files,{bsize,bavail:3200n})
 assert.equal(low.allocated,6n*bsize)
 assert.equal(low.fits,false)
 const at=generationSpace(files,{bsize:1n,bavail:10n**12n})
 assert.equal(generationSpace(files,{bsize:1n,bavail:at.required-1n}).fits,false)
 assert.equal(generationSpace(files,{bsize:1n,bavail:at.required}).fits,true)
 assert.equal(generationSpace(files,{bsize,bavail:262144n}).fits,true)
})
test('unknown available space and malformed size never count as adequate',()=>{
 for(const bad of [{},{bsize:0n,bavail:50n},{bsize,bavail:-1n},{bsize,bavail:NaN}])assert.throws(()=>generationSpace(files,bad))
 for(const bad of [-1,0.5,NaN,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>generationSpace([{name:'a',size:bad}],{bsize,bavail:10n**9n}))
})

test('a low-space build stops before it can touch the existing generation', t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'snapshot-preflight-'))
  const store = join(root, 'store'), base = join(root, 'base')
  for (const name of ['base','store','src','desktop','workbench']) fs.mkdirSync(join(root,name))
  fs.writeFileSync(join(base,'runtime'), Buffer.alloc(131073))
  fs.writeFileSync(join(root,'package.json'), '{}')
  fs.writeFileSync(join(root,'src','index.ts'), 'export {}')
  fs.writeFileSync(join(store,'current'), 'sealed')
  const layout = {base,source:root,store}
  const stat = t.mock.method(fs, 'statfsSync', (path, opts) => {
    assert.equal(path, store)
    assert.equal(opts.bigint, true)
    return {bsize,bavail:1n}
  })
  assert.throws(() => checkBuildSpace(layout), /空间不足/)
  assert.deepEqual(fs.readdirSync(store), ['current'])
  assert.equal(fs.readFileSync(join(store,'current'),'utf8'), 'sealed')
  stat.mock.mockImplementation(() => ({bsize,bavail:10n**9n}))
  assert.equal(checkBuildSpace(layout).allocated, 6n*bsize)
})
