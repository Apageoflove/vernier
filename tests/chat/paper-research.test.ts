import { test } from 'node:test';
import assert from 'node:assert/strict';
import {paperQuery, researchTools} from '../../src/chat/paper-research.ts';
import {decide} from '../../src/chat/permissions.ts';

test('DOIs retain all segments, conference and registration date filters stay distinct',()=>{
 const doi='10.18653/v1/2023.emnlp-main.398';
 assert.equal(paperQuery({mode:'doi',query:doi}).href,'https://api.crossref.org/works/'+doi);
 assert.throws(()=>paperQuery({mode:'doi',query:doi+'/../'}));
 assert.throws(()=>paperQuery({mode:'search',query:import.meta.url}));
 const parenthesized='10.3319/TAO.2009.05.25.02(IWNOP)';
 assert.ok(paperQuery({mode:'doi',query:parenthesized}).href.endsWith(parenthesized));
 const venue=paperQuery({mode:'conference',query:'Conference on Empirical Methods in Natural Language Processing',year:2023});
 assert.match(venue.searchParams.get('filter')!,/type:proceedings-article,from-pub-date:2023-01-01/);
 assert.match(paperQuery({mode:'daily',query:'large language models'}).searchParams.get('filter')!,/from-created-date:/);
});
test('All permissions covers ordinary public lookups only in local interactive sessions',()=>{
 for(const tool of ['paper_lookup','public_research_search']){
   const input={project:process.cwd(),runtime:process.cwd(),mode:'all' as const,tool,args:{query:'tencentcloud octop GitHub document processing RAG'}};
   assert.equal(decide(input).decision,'allow');
   for(const mode of ['ask','auto-edit','full'] as const)assert.equal(decide({...input,mode}).decision,'ask');
   assert.equal(decide({...input,restrictPublicSearch:true}).decision,'ask');
   assert.equal(decide({...input,access:'read'}).decision,'ask');
   for(const query of ['localhost','192.168.1.1','file:///','/etc/passwd','secret=value','token: hidden','..'+'/README.md','\n']){
     assert.equal(decide({...input,args:{query}}).decision,'deny');
   }
 }
});
test('Crossref needs external approval even in full mode. Evidence review needs no network',()=>{
 const input={project:process.cwd(),runtime:process.cwd(),mode:'full' as const,args:{}};
 assert.equal(decide({...input,tool:'paper_lookup'}).decision,'ask');
 assert.equal(decide({...input,tool:'citation_audit'}).decision,'allow');
 assert.equal(researchTools().name,'evidence-research');
});
