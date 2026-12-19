/* Library and original-file controls for the existing authenticated knowledge view. */
(() => {
  'use strict';
  const H = window.H, h = H.h;
  H.filePicker = ({onchange,...options}) => {
    const name=h('span',{class:'file-name',text:'未选择文件'});
    // Capture the filename before the consumer resets the control for a repeat selection.
    const input=h('input',{...options,type:'file',hidden:true,onchange:event=>{
      const selected=event.target.files[0];
      if(selected)name.title=name.textContent=selected.name;
      return onchange(event);
    }});
    return h('span',{class:'file-picker'},input,h('button',{type:'button',class:'btn',text:'选择文件',onclick:()=>input.click()}),name);
  };
  const formats = { markdown: 'Markdown', text: '文本', image: '图片', pdf: 'PDF', unknown: '未知格式' };

  /** Encode bounded chunks without converting a file to a string via a text decoder. */
  async function encode(file) {
    if (file.size > 1024 * 1024) throw Error('单个原件不得超过 1 MiB。');
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return btoa(binary);
  }

  /** Offer a download from local bytes only. Never follow URLs supplied by a document. */
  function save(data) {
    const bytes = Uint8Array.from(atob(data.base64), char => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    try { h('a', { href: url, download: data.document.filename }).click(); }
    finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  }

  /** Mount once, then call refresh on entry/project changes and clear on hide. */
  function mount(host, { context, reload, report }) {
    let generation = 0, selected, previousScope;
    /** Invalidate any outstanding HTTP, file-read or confirmation callback on exit. */
    function clear() {
      generation++;
      selected = previousScope = undefined;
      host.replaceChildren();
    }

    /** Load only a host-authorized catalog and retain selection by ID across renames. */
    async function refresh() {
      const page = ++generation, scope = context(), key = JSON.stringify(scope);
      if (previousScope !== key) selected = undefined;
      previousScope = key;
      const current = () => generation === page && JSON.stringify(context()) === key;
      const api = (op, fields = {}) => H.api.knowledge('originals', { ...scope, op, ...fields });
      host.replaceChildren();
      try {
        const { libraries, items } = await api('list');
        if (!current()) return;
        const library = libraries.find(item => item.id === selected) ?? libraries[0];
        selected = library?.id;
        const files = items.filter(item => item.libraryId === (selected ?? 'default'));
        const output = h('div', { class: 'knowledge-document-detail', 'aria-live': 'polite' });
        const actions = h('div', { class: 'market-actions' });
        const rows = h('div', { class: 'knowledge-documents' });
        let request = 0;
        /** Keep later previews authoritative and never write an old response into a new project. */
        async function run(work) {
          if (!current()) return;
          const sequence = ++request;
          const active = () => current() && sequence === request;
          output.replaceChildren();
          report('');
          try { await work(active); }
          catch (error) { if (active()) report(error.message); }
        }
        /** Use native keyboard-accessible buttons for every mutation and preview. */
        function button(text, work) {
          return h('button', { type: 'button', class: 'btn', text, onclick: () => run(work) });
        }
        /** Let the parent refresh its Markdown list, falling back to our own refresh. */
        async function changed(active) {
          if (!active()) return;
          await reload?.();
          if (active()) await refresh();
        }
        /** Check context again after asynchronous file reads so uploads cannot follow a scope switch. */
        function picker(doc) {
          const label = doc ? '替换原件' : '导入原件';
          const consent = h('input', { type: 'checkbox', 'aria-label': label + '时允许提取文本正文' });
          return h('div', { class: 'field' }, h('span', { class: 'field-label', text: label }),
            H.filePicker({ 'aria-label': doc ? label + ' ' + doc.filename : label, onchange: event => {
              const file = event.target.files[0];
              event.target.value = '';
              if (!file) return;
              const extractText = consent.checked && /\.(?:txt|log|csv|tsv|json|ya?ml)$/i.test(file.name);
              consent.checked = false;
              return run(async active => {
                if (doc && !await H.confirm({ title: '替换原件', body: doc.filename + ' → ' + file.name, ok: '替换' })) return;
                const base64 = await encode(file);
                if (!active()) return;
                const fields = { filename: file.name, base64, ...(extractText ? { extractText: true } : {}) };
                if (doc) await api('replace', { ...fields, id: doc.id, expectedRevision: doc.revision });
                else await api('import', { ...fields, libraryId: selected });
                await changed(active);
              });
            } }), h('label', { class: 'market-meta' }, consent, h('span', { text: ' 本次允许提取文本正文供检索' })));
        }

        const name = h('input', { class: 'input', 'aria-label': '栏目名称', placeholder: '栏目名称', maxlength: 160 });
        const select = h('select', { class: 'input', 'aria-label': '知识栏目', onchange: event => {
          if (!current()) return;
          selected = event.target.value;
          return refresh();
        } }, libraries.map(item => h('option', { value: item.id, text: item.name, selected: item.id === selected })));
        if (library) actions.append(select);
        actions.append(name, button('新建栏目', async active => {
          const created = await api('createLibrary', { name: name.value });
          if (active()) selected = created.id;
          await changed(active);
        }));
        if (library?.canManage) {
          const edit = { id: library.id, expectedRevision: library.revision };
          actions.append(button('重命名', async active => {
            await api('updateLibrary', { ...edit, name: name.value });
            await changed(active);
          }));
          if (library.scope.kind !== 'private') actions.append(button('设为私有', async active => {
            if (!await H.confirm({ title: '撤销栏目共享', body: library.name, ok: '设为私有' }) || !active()) return;
            await api('updateLibrary', { ...edit, scope: { kind: 'private' } });
            await changed(active);
          }));
          if (!files.length) actions.append(button('移除空栏目', async active => {
            if (!await H.confirm({ title: '移除空栏目', body: library.name, ok: '移除' }) || !active()) return;
            await api('removeLibrary', edit);
            await changed(active);
          }));
        }
        if (!library || library.canManage || library.revision === 0) actions.append(h('div',{class:'original-picker'},picker()));
        if (!files.length) rows.append(h('p', { class: 'market-meta', text: library ? '此栏目暂无可见文件。' : '可先新建栏目，也可直接导入原件。' }));
        for (const doc of files) {
          const ref = { documentId: doc.id, version: doc.version };
          const row = h('div', { class: 'knowledge-row' }, h('span', { text: doc.filename }),
            h('span', { class: 'market-meta', text: [formats[doc.format], 'v' + doc.version,
              doc.indexState === 'original-only' ? '仅保存原件' : doc.extractText ? '已授权正文检索' : '', doc.active ? '' : '已停用',
              doc.indexState === 'source-error' ? '原件校验失败' : ''].filter(Boolean).join(' · ') }));
          if (doc.active && doc.indexState !== 'source-error') row.append(
            button('预览', async active => {
              const data = await api('preview', ref);
              if (!active()) return;
              output.replaceChildren(h('h3', { text: doc.filename + ' · ' + data.byteLength + ' 字节' }),
                data.text === null ? h('p', { text: '该格式不提供在线预览，可下载原件。' }) : h('pre', { text: data.text }));
              if (data.truncated) output.append(h('p', { text: '仅预览前 16 KiB，完整内容请下载原件。' }));
            }),
            button('下载原件', async active => {
              const { token } = await api('ticket', ref);
              if (!active()) return;
              const data = await api('read', { token });
              if (active() && data.document.id === doc.id && data.document.version === doc.version) save(data);
            }));
          if (doc.canManage) {
            if (doc.format === 'text') {
              /** Both authorization and withdrawal must match the original revision on screen. */
              function rebuild(label, extractText) {
                return button(label, async active => {
                  if (extractText && !doc.extractText && !await H.confirm({ title: '提取正文',
                    body: doc.filename + ' 的正文将纳入本地索引，沿用当前读取权限。可随时收回提取。', ok: '允许提取' })) return;
                  if (!active()) return;
                  await api('rebuildText', { id: doc.id, expectedRevision: doc.revision, extractText });
                  await changed(active);
                });
              }
              if (doc.active && doc.indexState !== 'source-error') row.append(rebuild(doc.extractText ? '重建正文' : '提取正文', true));
              if (doc.extractText) row.append(rebuild('收回提取', false));
            }
            row.append(picker(doc), button(doc.active ? '停用' : '启用', async active => {
              await H.api.knowledge('update', { ...scope, id: doc.id, patch: { active: !doc.active, expectedRevision: doc.revision } });
              await changed(active);
            }), button('移除', async active => {
              if (!await H.confirm({ title: '移除资料和原件', body: doc.filename, ok: '移除' }) || !active()) return;
              await H.api.knowledge('remove', { ...scope, id: doc.id, revision: doc.revision });
              await changed(active);
            }));
          }
          rows.append(row);
        }
        host.replaceChildren(h('h2', { text: '栏目与原件' }), actions, rows, output);
      } catch (error) { if (current()) report(error.message); }
    }
    return { refresh, clear };
  }
  H.knowledgeOriginals = { mount };
})();
