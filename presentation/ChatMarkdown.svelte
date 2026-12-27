<!-- Parse into a sanitized fragment; render nodes directly without serializing markup back into HTML. -->
<script lang="ts">
  import type { Host } from './chat-host.ts';
  import ChatCopy from './ChatCopy.svelte';
  let {H,text,streaming=false}:{H:Host;text:string;streaming?:boolean}=$props();
  type Libraries={
    marked?:{parse(source:string,options:{gfm:true;async:false}):string};
    DOMPurify?:{sanitize(source:string,options:Record<string,unknown>):DocumentFragment};
    hljs?:{getLanguage(lang:string):unknown;highlight(src:string,options:{language:string;ignoreIllegals:true}):{value:string}};
  };
  const tags='p div span a img em b i strong ins del s strike u mark small sub sup kbd samp var abbr cite q pre code blockquote ul ol li br hr h1 h2 h3 h4 h5 h6 table thead tbody tfoot caption colgroup col tr td th details summary dl dt dd figure figcaption time wbr ruby rt rp'.split(' ');
  /** Restrict links again after image conversion. Never trust data-src or event attributes. */
  function parse(source:string) {
    const {marked,DOMPurify,hljs}=window as Window & Libraries;
    if(!marked||!DOMPurify) return null;
    try {
      const fragment=DOMPurify.sanitize(marked.parse(source,{gfm:true,async:false}),{
        RETURN_DOM_FRAGMENT:true,ALLOWED_TAGS:tags,ALLOW_DATA_ATTR:false,ALLOW_ARIA_ATTR:false,
        ALLOWED_ATTR:['alt','title','class','src','href','start','align','colspan','rowspan','open','width','height','dir','lang']
      });
      for(const image of fragment.querySelectorAll('img')){
        const src=image.getAttribute('src')||'';
        if(/^blob:|^\/(?![\\/])/.test(src)) continue;
        const link=document.createElement('a');
        if(/^https?:\/\//i.test(src)) link.href=src;
        link.textContent=image.alt||src;
        image.replaceWith(link);
      }
      for(const link of fragment.querySelectorAll('a')){
        link.target='_blank';link.rel='noopener noreferrer';
      }
      for(const code of fragment.querySelectorAll('pre code')){
        const lang=language(code),src=code.textContent??'';
        // Growing code can otherwise create thousands of transient span nodes on every paint.
        // The final snapshot still takes the full sanitizer and syntax-highlighting path.
        if(hljs&&src.length<60000&&(!streaming||src.length<2048)){
          try {
            if(lang&&hljs.getLanguage(lang)) code.replaceChildren(DOMPurify.sanitize(
              hljs.highlight(src,{language:lang,ignoreIllegals:true}).value,
              {RETURN_DOM_FRAGMENT:true,ALLOWED_TAGS:['span'],ALLOWED_ATTR:['class'],ALLOW_DATA_ATTR:false}));
            code.classList.add('hljs');
          }catch { /* Keep the sanitized plain source on highlighter failures. */ }
        }
      }
      return [...fragment.childNodes];
    }catch{return null;}
  }
  /** Keep the language label independent from the highlighter's availability. */
  function language(code:Element){return /language-([\w+#.-]+)/.exec(code.className)?.[1]??'';}
  /** Only attributes from the sanitized DOM reach Svelte. */
  function attributes(node:Element){return Object.fromEntries([...node.attributes].map(a=>[a.name,a.value]));}
  function localRef(node:HTMLElement){
    if(streaming||!H.panels?.projectPath||!H.panels.openArtifact)return '';
    const linked=node.localName==='a';
    if(!linked&&(node.localName!=='code'||node.closest('pre,a')))return '';
    const path=linked?node.getAttribute('href')||'':node.textContent?.trim()||'';
    if(!path||/^(?:https?:|\/\/|#)/i.test(path)||/[\r\n]/.test(path))return '';
    if(!linked&&!/\.(?:pdf|docx?|pptx?|xlsx?|csv|tsv|md|html?|txt|png|gif|jpe?g|svg|webp|mp[34]|wav|webm|zip|7z|tar\.gz|json|py|tsx?|js|css|svelte)$/i.test(path))return '';
    if(linked)return H.panels.projectPath(path)?path:'';
    // Plain code is not a download promise. Only promote paths backed by a
    // recorded file change. A bare name must map to a single project file.
    const key=H.panels.projectPath(path);
    if(!key)return '';
    const matches=new Set<string>();
    for(const turn of H.state.turns){
      if(turn.undone)continue;
      for(const b of turn.blocks){
        if(b.kind!=='change'||!b.change.path||b.change.reverted)continue;
        const relative=H.panels.projectPath(b.change.path);
        if(relative===key||!key.includes('/')&&relative.endsWith('/'+key))matches.add(relative);
      }
    }
    return matches.size===1?Array.from(matches)[0]:'';
  }
  let nodes=$derived(parse(text||''));
</script>
{#snippet children(list:ChildNode[])}
  {#each list as node}
    {#if node instanceof HTMLElement}
      {@const code=node.localName==='pre'?node.querySelector('code'):null}
      {@const path=localRef(node)}
      {#if path}
        <span class="artifact-ref">
          <button class="artifact-link" type="button" title={path} onclick={()=>H.panels.openArtifact?.(path)}><span aria-hidden="true">↗</span> {node.textContent||path}</button>
          <button class="artifact-save" type="button" aria-label={'下载副本 '+path} title="下载副本" onclick={()=>H.panels.openArtifact?.(path,true)}>↓</button>
        </span>
      {:else if code}
        <div class="code-block"><div class="code-head"><span class="code-lang">{language(code)||'text'}</span>
          {#if !streaming&&H.composer?.setText}<button type="button" class="draft-code" title="仅放入空白草稿，不执行" onclick={()=>{
            if(!H.composer.isEmpty()){H.toast('当前已有草稿，请复制代码后插入。','info');return;}
            H.composer.setText(code.textContent??'');H.composer.focus();
          }}>放入草稿</button>{/if}
          <ChatCopy {H} getText={()=>code.textContent??''} label="复制代码"/></div><pre>{@render children([...node.childNodes])}</pre></div>
      {:else if node.localName==='table'}
        <div class="table-wrap"><table>{@render children([...node.childNodes])}</table></div>
      {:else if ['img','br','hr','wbr','col'].includes(node.localName)}
        <svelte:element this={node.localName} {...attributes(node)}/>
      {:else}
        <svelte:element this={node.localName} {...attributes(node)}>{@render children([...node.childNodes])}</svelte:element>
      {/if}
    {:else if node.nodeType===Node.TEXT_NODE}{node.textContent}{/if}
  {/each}
{/snippet}
<div class="md" class:plain={!nodes}>{#if nodes}{@render children(nodes)}{:else}{text}{/if}</div>
