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
  let nodes=$derived(parse(text||''));
</script>
{#snippet children(list:ChildNode[])}
  {#each list as node}
    {#if node instanceof HTMLElement}
      {@const code=node.localName==='pre'?node.querySelector('code'):null}
      {#if code}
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
