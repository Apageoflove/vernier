/* Shared namespace, capability authentication, JSON API calls and the chat event stream. */
(() => {
  'use strict';
  const H = window.H = window.H || {};

  let currentId = null, approval = null, firstBootstrap = null;
  H.state = {
    settings: null, models: [], convs: new Map(), recentProjects: [], projects: [], selectedProject: '', commands: [], version: '',
    // Invalidate project-scoped controls synchronously, before the new conversation finishes loading.
    get currentId() { return currentId; },
    set currentId(id) {
      if (currentId === id) return;
      currentId = id;
      window.dispatchEvent?.(new Event('harness:current-conversation'));
    },
    turns: [], limit: 200, lastSeq: 0, pinned: true,
    draft: { project: '', modelId: null, permission: null, thinking: null },
    undoResults: new Map(), connected: false,
  };

  let key = '';
  const desktop = window.harnessDesktop?.isDesktop === true;
  (function initKey() {
    const match = location.hash.match(/(?:^#|&)key=([^&]+)/);
    if (desktop) {
      sessionStorage.removeItem('capabilityKey');
      key = window.harnessDesktop.sessionKey();
    } else {
      if (match) key = decodeURIComponent(match[1]);
      if (key) sessionStorage.setItem('capabilityKey', key);
      if (!key) key = sessionStorage.getItem('capabilityKey') || '';
    }
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  })();
  H.key = () => key;
  H.reload = () => location.reload();

  class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  H.ApiError = ApiError;

  async function request(path, method, body, extraHeaders, signal) {
    if (!key) throw new ApiError(401, '缺少认证密钥，请用带 #key=... 的入口链接打开本页。');
    const init = { method, signal, headers: { Authorization: 'Bearer ' + key, ...extraHeaders } };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try { response = await fetch(path, init); }
    catch { throw new ApiError(0, '无法连接到Trutina服务'); }
    const payload = await response.json().catch(() => ({ error: '响应不是 JSON' }));
    if (!response.ok) {
      throw new ApiError(response.status, typeof payload.error === 'string' ? payload.error : '请求失败：' + response.status);
    }
    return payload;
  }
  const get = path => request(path, 'GET');
  const post = (path, body = {}) => request(path, 'POST', body);
  const conv = (id, action) => '/api/chat/conversations/' + encodeURIComponent(id) + (action ? '/' + action : '');

  const automation = '/api/chat/automation';
  H.api = {
    automationOverview: (query = '') => get(automation + (query ? '?' + query : '')),
    automationDryRun: body => post(automation + '/rules/dry-run', body),
    automationSaveRule: (id, body) => request(automation + '/rules/' + encodeURIComponent(id), 'PUT', body),
    automationDecide: (digest, body) => post(automation + '/approvals/' + encodeURIComponent(digest), body),
    missionSnapshot: scope => post('/api/chat/mission-control', scope),
    missionAct: (scope, command) => post('/api/chat/mission-control/actions', { scope, command }),
    insightsGet: (section, query = '') => get('/api/chat/insights/' + section + (query ? '?' + query : '')),
    insightsPost: (section, action, body) => post('/api/chat/insights/' + section + '/' + action, body),
    runWhy: (runId, query = '') => get('/api/chat/why/' + encodeURIComponent(runId) + (query ? '?' + query : '')),
    why: (id, turnId) => get(conv(id, 'turns/' + encodeURIComponent(turnId) + '/why')),
    replay: id => post('/api/chat/replay', { session_id: id }),
    rooms: (action, body) => action ? post('/api/chat/assistant/rooms/' + action, body) : get('/api/chat/assistant/rooms'),
    knowledge: (action, body) => action ? post('/api/chat/knowledge/' + action, body) : get('/api/chat/knowledge' + (Object.keys(body??{}).length ? '?' + new URLSearchParams(body) : '')),
    plugins: () => get('/api/chat/plugins'),
    isolated: (action, body) => post('/api/chat/isolated/' + encodeURIComponent(action), body),
    async libraryFile(conversationId, id) {
      if (!key) throw new ApiError(401, '缺少桌面授权');
      const result = await fetch('/api/chat/library', {method:'POST', headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
        body:JSON.stringify({conversationId,id}),redirect:'error',cache:'no-store'});
      if (!result.ok) throw new ApiError(result.status, '无权访问或作品完整性校验失败');
      return result.blob();
    },
    miniApps: () => get('/api/chat/plugins/miniapps'),
    plugin: (action, body) => post('/api/chat/plugins/' + action, body),
    skillSettings: (path, body) => body === undefined ? get('/api/chat/' + path) : post('/api/chat/' + path, body),
    ledger: (id, method = 'GET', body) => request(conv(id, 'ledger'), method, body),
    memorySource: (id, ref) => get(conv(id, 'memory/source/' + encodeURIComponent(ref))),
    conversationMemory: (id, method = 'GET', body) => request(conv(id, 'memory'), method, body),
    conversationInjections: (id, turnId) => get(conv(id, 'injections' + (turnId ? '/' + encodeURIComponent(turnId) : ''))),
    setInjection: (id, key, enabled) => request(conv(id, 'injections'), 'PATCH', {key, enabled}),
    rewindPreview: (id, turnId) => post(conv(id, 'rewind/preview'), { turnId }),
    rewind: (id, body) => post(conv(id, 'rewind'), body),
    storage: body => body === undefined ? get('/api/chat/storage') : post('/api/chat/storage', body),
    bootstrap: async () => {
      if (firstBootstrap) {
        const pending=firstBootstrap;
        firstBootstrap=null;
        const response=await pending;
        if ('error' in response) throw response.error;
        approval=response.value.dispatchApproval || null;
        return response.value;
      }
      const result=await get('/api/chat/bootstrap');
      approval=result.dispatchApproval || null;
      return result;
    },
    /** Whether a staged desktop build is waiting to be installed by the shell. Read-only. */
    updateOffer: () => get('/api/chat/desktop-update/offer'),
    continueInNew:(id,body)=>post(conv(id,'handoff'),body),
    handoff: id => get(conv(id, 'handoff')),
    exportTranscript: id => get(conv(id, 'export-text')),
    importTranscript: (bundle, project) => post('/api/chat/import-transcript', { bundle, project }),
    conversation: id => get(conv(id)),
    projectHistory: (id, before=0) => get(conv(id,'project-history')+'?before='+encodeURIComponent(before)),
    research: (id, run) => get(conv(id, 'research/' + encodeURIComponent(run))),
    /** Every research run of a conversation as acceptance projections, so a reopened session still knows the next item. */
    researchRuns: id => get(conv(id, 'research')),
    researchAcceptance: (id, run) => get(conv(id, 'research/' + encodeURIComponent(run) + '/acceptance')),
    /** Host-driven dispatch of an approved version; the request stays pending until the ready tasks finished. */
    researchAdvance: (id, run, digest) => post(conv(id, 'research/' + encodeURIComponent(run) + '/advance'), { digest }),
    researchDecide: (id, run, action, digest, ticket) => request(conv(id, 'research/' + encodeURIComponent(run) + (action === 'cancel' ? '/cancel' : '/decision')),
      'POST', action === 'cancel' ? {} : { digest, decision: action }, { 'X-Trutina-Research-Approval': ticket }),
    backgroundJobs: id=>get(conv(id,'background-jobs')),
    taskGraph: (id, body) => body === undefined ? get(conv(id,'supervisor/graph')) : post(conv(id,'supervisor/graph'),body),
    graphDiff: (id, runId) => post(conv(id,'supervisor/graph-diff'),{runId}),
    supervisor: id => get(conv(id, 'supervisor')),
    supervisorMode: (id, body) => body === undefined ? get(conv(id, 'supervisor/mode')) : post(conv(id, 'supervisor/mode'), body),
    supervisorPolicy: body => body === undefined ? get('/api/chat/supervisor/policy') : post('/api/chat/supervisor/policy', body),
    supervisorWriterGrant: (id, body) => body === undefined ? get(conv(id, 'supervisor/writer-grant')) : post(conv(id, 'supervisor/writer-grant'), body),
    supervisorHandoff: (id, runId) => post(conv(id, 'supervisor/handoff'), { runId }),
    supervisorRetry: (id, runId, tier) => post(conv(id, 'supervisor/retry'), { runId, tier }),
    usage: id => get(conv(id, 'usage')),
    usageRequests: id => get(conv(id, 'usage/requests')),
    createConversation: body => post('/api/chat/conversations', body),
    update: (id, patch) => post(conv(id, 'update'), patch),
    remove: id => post(conv(id, 'delete'), {}),
    // The request id lets the backend recognise a resend after a lost response instead of starting another run.
    send: async (id, body) => {
      const payload = { ...body, requestId: body.requestId ?? crypto.randomUUID() };
      if (approval && approval.conversationId===id && !body.attachments?.length && Date.now()<approval.until) {
        const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(body.text));
        const digest=Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
        if (digest===approval.digest) {
          if(!window.confirm('使用本机本轮授权？最多 '+approval.requests+' 次请求，合计上限 '+approval.microUSD+' 微美元。')) throw new ApiError(409,'已取消授权发送');
          payload.requestId=approval.requestId;
        }
      }
      for (let attempt = 0; ; attempt++) {
        try { return await post(conv(id, 'send'), payload); }
        catch (error) {
          if (!(error instanceof ApiError) || error.status !== 0 || attempt >= 2) throw error;
          await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
        }
      }
    },
    steerQueue: (id, signal) => request(conv(id, 'steer-queue'), 'POST', {}, undefined, signal),
    withdrawSteer: (id, steerId) => post(conv(id, 'steer-withdraw'), { steerId }),
    editSteer: (id, steerId, patch) => post(conv(id, 'steer-edit'), { steerId, ...patch }),
    reorderSteer: (id, orderedIds) => post(conv(id, 'steer-reorder'), { orderedIds }),
    revokeSessionGrants: id => post(conv(id, 'revoke-session-grants')),
    projectGuidance: (id, change = {action:'view'}) => post(conv(id, 'project-guidance'), change),
    abort: id => post(conv(id, 'abort'), {}),
    continueTurn: (id, turnId, modelId) => post(conv(id, 'continue'), { turnId, modelId }),
    undo: (id, turnId, revision) => post(conv(id, 'undo'), { turnId, revision }),
    restoreFile: (id, { turnId, blockId, direction }) => post(conv(id, 'restore-file'), { turnId, blockId, direction }),
    compact: id => post(conv(id, 'compact'), {}),
    approval: (approvalId, decision) => post('/api/chat/approvals/' + encodeURIComponent(approvalId), { decision }),
    search: query => post('/api/chat/search', { query }),
    async settings(patch, original = H.state.settings) {
      if (!original) return post('/api/chat/settings',patch);
      const fields=Object.keys(patch).sort().map(key=>[key,original[key]]);
      const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(fields)));
      const base=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
      return request('/api/chat/settings','POST',patch,{'X-Settings-Base':base});
    },
    settingsResource: (action, body) => post('/api/chat/settings-resources/'+encodeURIComponent(action), body),
    refreshModels: () => post('/api/chat/models/refresh', {}),
    providers: () => get('/api/chat/providers'),
    saveProvider: provider => post('/api/chat/providers/save', provider),
    deleteProvider: id => post('/api/chat/providers/delete', { id }),
    testProvider: id => post('/api/chat/providers/test', { id }),
    suggest: (project, query) => post('/api/chat/files/suggest', { project, query }),
    memory: () => get('/api/chat/memory'),
    saveMemory: body => request('/api/chat/memory', 'PUT', body),
    memoryEntries: () => get('/api/chat/memory/entries'),
    addMemoryEntry: (target, text) => post('/api/chat/memory/entries', { target, text }),
    editMemoryEntry: (target, index, hash, text) => request('/api/chat/memory/entries/' + target + '/' + index, 'PATCH', { hash, text }),
    deleteMemoryEntry: (target, index, hash) => request('/api/chat/memory/entries/' + target + '/' + index, 'DELETE', { hash }),
    undoMemory: target => post('/api/chat/memory/undo', target ? { target } : {}),
    ownerMemoryEntries: id => get(conv(id, 'owner-memory-entries')),
    memoryBindings: id => get(conv(id, 'memory-bindings')),
    bindMemoryBot: (id, bot, bound) => post(conv(id, 'memory-bindings'), {bot, bound}),
    memoryProposals: id => get(conv(id, 'memory-proposals')),
    decideMemoryProposal: (conversation, id, scope, decision) => post(conv(conversation, 'memory-proposals'), { id, scope, decision }),
    learningRuns: (limit = 20) => get('/api/chat/learning/runs?limit=' + Number(limit)),
    /** Project scope is resolved by the host. Never send a path, transcript or client policy. */
    learningReplay(conversationId, action, id, signal) {
      if (typeof conversationId !== 'string' || !conversationId.trim() ||
          !['view', 'enable', 'disable', 'replay', 'revoke'].includes(action) ||
          (action === 'revoke' && (typeof id !== 'string' || !id.trim()))) throw new Error('离线提案请求无效');
      const body = { conversationId, action };
      if (action === 'revoke') body.id = id;
      return request('/api/chat/learning/replay', 'POST', body, undefined, signal);
    },
    reviewNow: conversationId => post('/api/chat/learning/review', conversationId ? { conversationId } : {}),
    importScan: (kind, directory) => post('/api/chat/memory/import/scan', { kind, directory }),
    importApply: items => post('/api/chat/memory/import/apply', { items }),
    cron: () => get('/api/chat/cron'),
    importMaus: (role, routine) => post('/api/chat/cron/maus-import', { role, routine }),
    saveCron: job => post('/api/chat/cron/save', job),
    deleteCron: id => post('/api/chat/cron/delete', { id }),
    runCron: id => post('/api/chat/cron/run', { id }),
    bot: () => get('/api/chat/bot'),
    assistant: () => get('/api/chat/assistant'),
    createAssistant: body => post('/api/chat/assistant/conversations', body),
    manageWatch: body => post('/api/chat/assistant/watch/manage',body),
    confirmAssistantWatch: body => post('/api/chat/assistant/watch/confirm', body),
    saveAssistant: body => post('/api/chat/assistant/settings', body),
    runDigest: () => post('/api/chat/assistant/digest/run', {}),
    saveBot: body => post('/api/chat/bot', body),
    folders: path => post('/api/folders', { path }),
    projects: () => get('/api/chat/projects'),
    remote: (action, body) => post('/api/chat/remote/' + action, body),
    worktrees: () => get('/api/chat/worktrees'),
    previewWorktree: body => post('/api/chat/worktrees/preview', body),
    createWorktree: body => post('/api/chat/worktrees/create', body),
    worktree: (id, operation, body) => post('/api/chat/worktrees/' + encodeURIComponent(id) + '/' + operation, body),
    addProject: body => post('/api/chat/projects', body),
    checkProject: path => post('/api/chat/projects/check', { path }),
    updateProject: (id, patch) => request('/api/chat/projects/' + encodeURIComponent(id), 'PATCH', patch),
    removeProject: id => request('/api/chat/projects/' + encodeURIComponent(id), 'DELETE', {}),
    normalizeProvider: (baseUrl, api) => post('/api/chat/providers/normalize', { baseUrl, api }),
    checkProvider: (provider, modelId) => post('/api/chat/providers/check', modelId ? { provider, modelId } : { provider }),
    diagnoseProvider: (provider, modelId) => post('/api/chat/providers/diagnose', { provider, modelId, confirmBilling: true }),
    providerModels: (provider, fetch) => post('/api/chat/providers/models', { provider, fetch }),
    proxy: () => get('/api/chat/proxy'),
    saveProxy: body => post('/api/chat/proxy', body),
    explorer: (op, body) => post('/api/explorer/' + op, body),
    videoLessons: body => post('/api/chat/video/lessons', body),
    videoDecision: body => post('/api/chat/video/decision', body),
    async videoFile(path) {
      const response = await fetch('/api/chat/video/file', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '文件读取失败');
      return response.blob();
    },
    async download(body) {
      const response = await fetch('/api/explorer/download', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '文件下载失败');
      return response.blob();
    },
    async media(body) {
      const response = await fetch('/api/explorer/media', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '媒体读取失败');
      return response.blob();
    },
  };

  /**
   * Read the SSE stream over fetch so the bearer header can be sent. Reconnects with
   * exponential backoff and resumes from the last seen sequence number.
   */
  H.openEvents = function openEvents({ since, getBody = () => ({ since: since() }), announce = true, onEvent, onState }) {
    let stopped = false;
    let attempt = 0;
    let controller = null;
    let cancelRetry = null;

    async function loop() {
      while (!stopped) {
        controller = new AbortController();
        let failure;
        try {
          const response = await fetch('/api/chat/events', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
            body: JSON.stringify(getBody()),
            signal: controller.signal,
          });
          if (stopped) return;
          if (!response.ok || !response.body) {
            const payload = await response.json().catch(() => null);
            throw new ApiError(response.status, payload?.error || '事件流连接失败：' + response.status);
          }
          onState('open', attempt);
          if (announce) window.dispatchEvent(new Event('harness:stream-open'));
          attempt = 0;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let data = [];
          const dispatch = () => {
            if (stopped || !data.length) return;
            const raw = data.join('\n');
            data = [];
            let event;
            try { event = JSON.parse(raw); } catch { return; }
            try { onEvent(event); } catch (error) { console.error('处理事件失败', error); }
          };
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let index;
            while ((index = buffer.indexOf('\n')) >= 0) {
              let line = buffer.slice(0, index);
              buffer = buffer.slice(index + 1);
              if (line.endsWith('\r')) line = line.slice(0, -1);
              if (line === '') dispatch();
              else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
            }
          }
        } catch (error) {
          if (stopped) return;
          failure = error;
        }
        if (stopped) return;
        onState('retry', attempt, failure);
        if (stopped) return;
        await new Promise(resolve => {
          const timer = setTimeout(resolve, Math.min(15000, 800 * 2 ** attempt++));
          cancelRetry = () => { clearTimeout(timer); resolve(); };
        });
        cancelRetry = null;
      }
    }
    void loop();
    return { stop() { stopped = true; controller?.abort(); cancelRetry?.(); } };
  };
  // The authenticated desktop may fetch its first snapshot while deferred view scripts parse.
  // Keep the same rejection semantics even when it settles before app.js installs a handler.
  if(desktop && key && typeof document!=='undefined' && document.currentScript?.defer)
    firstBootstrap=get('/api/chat/bootstrap').then(value=>({value}),error=>({error}));
})();
