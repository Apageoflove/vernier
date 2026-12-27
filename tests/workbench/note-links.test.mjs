import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
const read=p=>readFileSync(new URL('../../'+p,import.meta.url),'utf8');
const window={H:{}};
new Function('window',read('workbench/rag.js'))(window);
const root={name:'README.md',text:read('README.md')};
const guide={name:'trutina-current-guide.md',text:read('docs/trutina-current-guide.md')};
test('Local notes show real README backlinks without importing or following URLs',()=>{
 const [a,b]=window.H.noteLinks([root,guide]);
 assert.ok(a.outgoing.has(b)&&b.incoming.has(a));
 assert.ok(![...a.unresolved].some(line=>line.startsWith('https:')));
 const [duplicate]=window.H.noteLinks([root,guide,guide]);
 assert.equal(duplicate.outgoing.size,0);
});
test('Wikilinks resolve aliases and sections and ignore inline and fenced code',()=>{
 const link='[[docs/trutina-current-guide#操作|当前指南]]';
 const [a,b]=window.H.noteLinks([{...root,text:link},guide]);
 assert.ok(b.incoming.has(a));
 const [code]=window.H.noteLinks([{...root,text:'`'+link+'`\n~~~\n'+link+'\n~~~'},guide]);
 assert.equal(code.outgoing.size,0);
});
