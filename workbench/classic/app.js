/* Trutina Harness 任务工作台：片段密钥认证、任务流程与安全渲染。 */
"use strict";

const API_TASKS = "/api/tasks";
const API_FOLDERS = "/api/folders";
const ACTIVE_STAGES = new Set(["running"]);
const POLL_INTERVAL_MS = 450;

const state = {
  capabilityKey: "",
  tasks: [],
  selectedTask: null,
  pendingTaskId: null,
  busyAction: "",
  pollTimer: 0,
  recentProjects: [],
  currentFolder: null,
};

const elements = {
  status: document.getElementById("connection-status"),
  newTaskForm: document.getElementById("new-task-form"),
  projectInput: document.getElementById("project-input"),
  projectPicker: document.getElementById("project-picker"),
  folderPicker: document.getElementById("folder-picker"),
  folderDialog: document.getElementById("folder-dialog"),
  folderCurrentPath: document.getElementById("folder-current-path"),
  folderError: document.getElementById("folder-error"),
  folderOptions: document.getElementById("folder-options"),
  folderUpButton: document.getElementById("folder-up-button"),
  folderUseButton: document.getElementById("folder-use-button"),
  projectError: document.getElementById("project-error"),
  promptInput: document.getElementById("prompt-input"),
  filesInput: document.getElementById("files-input"),
  casesInput: document.getElementById("cases-input"),
  kindInput: document.getElementById("kind-input"),
  modelInput: document.getElementById("model-input"),
  createTaskButton: document.getElementById("create-task-button"),
  formStatus: document.getElementById("form-status"),
  emptyDetail: document.getElementById("empty-detail"),
  selectedTask: document.getElementById("selected-task"),
  taskProject: document.getElementById("task-project"),
  taskKind: document.getElementById("task-kind"),
  taskStage: document.getElementById("task-stage"),
  taskModel: document.getElementById("task-model"),
  taskPrompt: document.getElementById("task-prompt"),
  taskFiles: document.getElementById("task-files"),
  taskCases: document.getElementById("task-cases"),
  taskSpec: document.getElementById("task-spec"),
  taskSteps: document.getElementById("task-steps"),
  taskOutput: document.getElementById("task-output"),
  taskReceipt: document.getElementById("task-receipt"),
  taskErrorSection: document.getElementById("task-error-section"),
  taskError: document.getElementById("task-error"),
  approveButton: document.getElementById("approve-button"),
  runButton: document.getElementById("run-button"),
  verifyButton: document.getElementById("verify-button"),
  acceptFormToggle: document.getElementById("accept-form-toggle"),
  acceptForm: document.getElementById("accept-form"),
  acceptNoteInput: document.getElementById("accept-note-input"),
  acceptButton: document.getElementById("accept-button"),
  refreshButton: document.getElementById("refresh-button"),
  loadTasksButton: document.getElementById("load-tasks-button"),
  taskList: document.getElementById("task-list"),
  taskListEmpty: document.getElementById("task-list-empty"),
  approvalDialog: document.getElementById("approval-dialog"),
  approvalProject: document.getElementById("approval-project"),
  approvalSpec: document.getElementById("approval-spec"),
  approvalFiles: document.getElementById("approval-files"),
  reworkButton: document.getElementById("rework-button"),
  reconcileButton: document.getElementById("reconcile-button"),
  reworkForm: document.getElementById("rework-form"),
  reworkNoteInput: document.getElementById("rework-note-input"),
  reworkSubmit: document.getElementById("rework-submit"),
  staleBadge: document.getElementById("stale-badge"),
  requireRedInput: document.getElementById("require-red-input"),
  inheritInput: document.getElementById("inherit-input"),
};

const stageText = {
  planned: "待批准",
  ready: "只读待分析",
  running: "运行中",
  review: "只读待确认",
  finished: "已完成",
  attention: "检查未通过",
  // Phase A / B4: blocked on the operator, which is a different situation from a failed check.
  awaiting_user: "等待你处理",
};

const kindText = { read: "只读", large: "修改" };

function requireCapabilityKey() {
  if (state.capabilityKey) return state.capabilityKey;
  throw new Error("缺少认证能力密钥，请用带 #key=... 的入口链接打开本页。");
}

async function request(path, init = {}) {
  const key = requireCapabilityKey();
  const response = await fetch(path, {
    ...init,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });

  const payload = await response.json().catch(() => ({ error: "响应不是 JSON" }));
  if (!response.ok) {
    const error = new Error(typeof payload.error === "string" ? payload.error : `请求失败：${response.status}`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

/** A server reply, even an error, proves the connection works; only a thrown fetch means it failed. */
function reportRequestError(error) {
  if (typeof error?.status === "number") setConnection("ok", "已连接");
  else setConnection("error", "连接失败");
}

function parseTasks(payload) {
  if (payload === null || typeof payload !== "object" || !Array.isArray(payload.tasks)) {
    throw new Error("任务列表响应格式不正确");
  }
  return payload.tasks;
}

function requireDetail(payload) {
  if (payload === null || typeof payload !== "object" || typeof payload.id !== "string" || typeof payload.stage !== "string") {
    throw new Error("任务详情响应格式不正确");
  }
  return payload;
}

function setConnection(kind, text) {
  elements.status.className = `status-pill is-${kind}`;
  elements.status.textContent = text;
}

function setFormStatus(message, isError = false) {
  elements.formStatus.textContent = message;
  elements.formStatus.className = isError ? "inline-status is-error" : "inline-status";
}

function setText(element, value) {
  element.textContent = value === null || value === undefined || value === "" ? "—" : String(value);
}

function formatJson(value) {
  if (value === null || value === undefined || value === "") return "—";
  try {
    return typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function displayList(listElement, values, ordered) {
  listElement.replaceChildren();
  for (const value of values) {
    const item = document.createElement("li");
    const content = document.createElement(ordered ? "div" : "code");
    content.textContent = String(value);
    item.append(content);
    listElement.append(item);
  }
}

function displaySteps(steps) {
  elements.taskSteps.replaceChildren();
  if (!Array.isArray(steps) || steps.length === 0) {
    const item = document.createElement("li");
    item.textContent = "暂无记录";
    elements.taskSteps.append(item);
    return;
  }

  for (const step of steps) {
    if (step === null || typeof step !== "object") continue;
    const item = document.createElement("li");
    const title = document.createElement("strong");
    title.textContent = String(step.name ?? "未命名步骤");
    item.append(title);
    if (step.detail) {
      const detail = document.createElement("span");
      detail.textContent = String(step.detail);
      item.append(detail);
    }
    if (step.at) {
      const time = document.createElement("time");
      time.dateTime = String(step.at);
      time.textContent = new Date(step.at).toLocaleString("zh-CN", { hour12: false });
      item.append(time);
    }
    elements.taskSteps.append(item);
  }
}

function displayReceipt(receipt) {
  const json = formatJson(receipt);
  elements.taskReceipt.firstElementChild.textContent = json;
  elements.taskReceipt.hidden = false;
  const list = document.getElementById('receipt-checks');
  list.replaceChildren();
  for (const check of receipt?.checks ?? []) {
    const line = document.createElement('li');
    const label = {verifier:'验证席',lead:'主控',executor:'执行席'}[check.actor] ?? '检查';
    line.textContent = `${label} · ${check.caseId} · ${check.passed}/${check.total} 通过`;
    list.append(line);
  }
}

function displayError(error) {
  elements.taskError.textContent = error;
  elements.taskErrorSection.hidden = false;
}

function actionEnabled(stage, kind, task = state.selectedTask) {
  // Phase A / B4: awaiting_user presents as attention, so a task waiting on the operator keeps every
  // action the attention stage already allowed instead of having all its buttons disabled.
  const gated = stage === "awaiting_user" ? "attention" : stage;
  const reopenable = kind === "large" && gated === "attention" && task?.started === true && task?.receipt?.recordedStatus !== 'finished';
  return {
    approve: kind === "large" && gated === "planned",
    run: kind === "read" && (gated === "ready" || gated === "attention"),
    verify: reopenable && (task?.hadRed === true || task?.requireRed === false),
    rework: reopenable,
    reconcile: gated === "attention" && task?.started === true,
    accept: kind === "read" && gated === "review",
  };
}

function renderTask(detail) {
  const previous=state.selectedTask;
  const isNew = state.selectedTask?.id !== detail.id;
  const scroller = document.getElementById('chat-scroll');
  const following = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 75;
  const changed = state.selectedTask?.id !== detail.id || state.selectedTask.stage !== detail.stage;
  state.selectedTask = detail;
  document.body.classList.add('has-task');
  window.sessionStorage.setItem('selectedTask',detail.id);
  elements.emptyDetail.hidden = true;
  elements.selectedTask.hidden = false;
  if (changed) { elements.acceptForm.hidden = true; elements.acceptNoteInput.value = ''; elements.reworkForm.hidden = true; elements.reworkNoteInput.value = ''; }
  elements.taskErrorSection.hidden = true;
  elements.staleBadge.hidden = detail.stale !== true;

  setText(elements.taskProject, detail.project);
  document.getElementById('chat-project').textContent = detail.project;
  document.getElementById('selected-title').textContent = detail.kind === 'large' ? '修改任务' : '只读对话';
  document.getElementById('inspector-title').textContent = '任务面板';
  setText(elements.taskKind, kindText[detail.kind] ?? detail.kind);
  setText(elements.taskStage, stageText[detail.stage] ?? detail.stage);
  setText(elements.taskModel, detail.modelId ?? '默认模型');
  elements.taskPrompt.firstElementChild.textContent = String(detail.prompt ?? "");
  if(isNew){
    displayList(elements.taskFiles, Array.isArray(detail.files) ? detail.files : [], false);
    displayList(elements.taskCases, Array.isArray(detail.cases) ? detail.cases : [], true);
  }
  if(isNew||previous.spec!==detail.spec)elements.taskSpec.firstElementChild.textContent = formatJson(detail.spec);
  elements.taskOutput.firstElementChild.textContent = formatJson(detail.output);
  if(isNew||JSON.stringify(previous.receipt)!==JSON.stringify(detail.receipt))displayReceipt(detail.receipt ?? "null");
  if(isNew||previous.steps?.length!==detail.steps?.length||previous.steps?.at(-1)?.at!==detail.steps?.at(-1)?.at)displaySteps(detail.steps);
  renderProcess(detail);
  syncExplorer();
  for (const [element, visible] of [[elements.taskReceipt, detail.receipt], [elements.taskSpec, detail.spec], [elements.taskOutput, detail.output && !detail.processTurns?.length]]) element.closest('section').hidden = !visible;
  if(!isNew && following) scroller.scrollTop = scroller.scrollHeight;
  if (typeof detail.error === "string" && detail.error) displayError(detail.error);

  updateTaskSelection(detail.id);
  setButtonStates();
}

function updateTaskSelection(taskId) {
  for (const button of elements.taskList.querySelectorAll('button[data-task-id]')) {
    button.classList.toggle("is-selected", button.dataset.taskId === taskId);
    button.setAttribute("aria-current", button.dataset.taskId === taskId ? "true" : "false");
  }
}

function renderTaskList(tasks) {
  state.tasks = tasks;
  elements.taskList.replaceChildren();
  elements.taskListEmpty.hidden = tasks.length > 0;
  const groups = new Map();
  for (const task of tasks) {
    if (task === null || typeof task !== "object") continue;
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.taskId = String(task.id);

    const stage = document.createElement("span");
    stage.className = "task-row-stage";
    stage.textContent = stageText[task.stage] ?? String(task.stage);
    const prompt = document.createElement("span");
    prompt.className = "task-row-prompt";
    prompt.textContent = String(task.prompt ?? "");
    const meta = document.createElement("span");
    meta.className = "task-row-meta";
    meta.textContent = task.project ?? '—';

    button.append(stage, prompt);
    button.addEventListener("click", () => selectTask(task.id));
    item.append(button);
    const project=task.project || '项目';
    if(!groups.has(project)){
      const section=node('li','project-group');const fold=node('details','');
      const caption=node('summary','',project.split(/[\\/]/).filter(Boolean).at(-1)||project);caption.title=project;
      const key='zhiheng.project.'+project;fold.open=sessionStorage.getItem(key)!=='closed';
      caption.addEventListener('click',()=>sessionStorage.setItem(key,fold.open?'closed':'open'));
      const list=node('ul','');fold.append(caption,list);section.append(fold);elements.taskList.append(section);groups.set(project,list);
    }
    groups.get(project).append(item);
  }
  if (state.selectedTask) updateTaskSelection(state.selectedTask.id);
}

async function loadTasks({ silent = false } = {}) {
  if (!silent) setConnection("busy", "载入中");
  try {
    const tasks = parseTasks(await request(API_TASKS));
    renderTaskList(tasks);
    setConnection("ok", "已连接");
    return tasks;
  } catch (error) {
    renderTaskList([]);
    reportRequestError(error);
    if (!silent) setFormStatus(error.message, true);
    return [];
  }
}

async function selectTask(taskId) {
  stopPolling();
  state.selectionRequest = taskId;
  try {
    const detail = requireDetail(await request(`${API_TASKS}/${encodeURIComponent(taskId)}`));
    if (state.selectionRequest !== taskId) return;
    renderTask(detail);
    if (ACTIVE_STAGES.has(detail.stage)) startPolling(taskId);
    setConnection("ok", "已连接");
  } catch (error) {
    if(state.selectionRequest!==taskId)return;
    displayError(error.message);
    reportRequestError(error);
  }
}

function splitLines(value) {
  return value.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
}

async function createTask(event) {
  event.preventDefault();
  if (state.busyAction) return;
  elements.projectError.hidden = true;
  const project = elements.projectInput.value.trim();
  const prompt = elements.promptInput.value.trim();
  const files = splitLines(elements.filesInput.value);
  const modify = elements.kindInput.value === 'large';
  const cases = modify ? splitLines(elements.casesInput.value) : [];

  if (!isAbsoluteProject(project)) {
    const message = "项目路径必须是绝对路径，例如 F:\\work\\demo 或 /home/me/demo。";
    elements.projectError.textContent = message;
    elements.projectError.hidden = false;
    setFormStatus(message, true);
    setPanel('inspector', false);
    window.harnessExplorer.showTab('overview');
    elements.projectInput.focus();
    return;
  }
  if (!prompt || (modify && (!files.length || !cases.length))) {
    setFormStatus(modify ? '请填写任务描述、授权文件和验收用例。' : '请填写任务描述。', true);
    return;
  }

  const body = {
    project,
    prompt,
    kind: elements.kindInput.value === "large" ? "large" : "read",
    files,
    cases,
  };
  if (elements.modelInput.value) body.modelId = elements.modelInput.value;
  if (modify && elements.requireRedInput.value) body.requireRed = elements.requireRedInput.value === "true";
  if (modify && elements.inheritInput.checked) body.inheritRegression = true;

  state.busyAction = "create";
  setButtonStates();
  setFormStatus("创建中...");
  try {
    const detail = requireDetail(await request(API_TASKS, { method: "POST", body: JSON.stringify(body) }));
    state.selectionRequest=detail.id;renderTask(detail);
    setFormStatus("任务已创建");
    await loadTasks({ silent: true });
    if (ACTIVE_STAGES.has(detail.stage)) startPolling(detail.id);
  } catch (error) {
    setFormStatus(error.message, true);
  } finally {
    state.busyAction = "";
    setButtonStates();
  }
}

async function taskAction(path, body, busyName) {
  const taskId = state.selectedTask?.id;
  if (!taskId || state.busyAction) return;
  state.busyAction = busyName;
  setButtonStates();
  try {
    const detail = requireDetail(await request(`${API_TASKS}/${encodeURIComponent(taskId)}/${path}`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }));
    if(state.selectedTask?.id!==taskId||state.selectionRequest!==taskId)return false;
    renderTask(detail);
    if (ACTIVE_STAGES.has(detail.stage)) startPolling(detail.id);
    else stopPolling();
    await loadTasks({ silent: true });
    setConnection("ok", "已连接");
    return true;
  } catch (error) {
    if(state.selectedTask?.id!==taskId||state.selectionRequest!==taskId)return false;
    displayError(error.message);
    reportRequestError(error);
  } finally {
    state.busyAction = "";
    setButtonStates();
  }
}

function setButtonStates() {
  elements.createTaskButton.disabled = Boolean(state.busyAction);
  const detail = state.selectedTask;
  if (!detail) {
    elements.approveButton.disabled = true;
    elements.runButton.disabled = true;
    elements.verifyButton.disabled = true;
    elements.reworkButton.disabled = true;
    elements.reconcileButton.disabled = true;
    elements.acceptFormToggle.disabled = true;
    return;
  }
  const enabled = actionEnabled(detail.stage, detail.kind);
  const canAsk = !state.busyAction && detail.started && ['review','attention','finished'].includes(detail.stage);
  const run=detail.stage==='running' && detail.activeRun;
  const stop=document.getElementById('cancel-run');
  stop.hidden=!run;
  stop.disabled=!run||run.stopping||run.committing||!!state.busyAction;
  stop.textContent=run?.stopping||state.busyAction==='cancel'?'正在停止…':'停止本轮';
  document.getElementById('followup-button').hidden=!!run;
  document.getElementById('followup-button').disabled = !canAsk;
  document.getElementById('followup-input').disabled = !canAsk;
  const hint=run?.stopping||state.busyAction==='cancel'?'正在等待已开始的操作收尾':run?.committing?'正在保存验收回执':canAsk?'只读追问 · Ctrl + Enter 发送':'当前步骤完成后可继续追问';
  const status=document.getElementById('followup-hint');if(status.textContent!==hint)status.textContent=hint;
  for (const [button, allowed] of [[elements.runButton, enabled.run], [elements.verifyButton, enabled.verify], [elements.reworkButton, enabled.rework], [elements.reconcileButton, enabled.reconcile], [elements.acceptFormToggle, enabled.accept], [elements.approveButton, enabled.approve]]) {
    button.hidden = !allowed;
    button.disabled = !allowed || state.busyAction !== "";
  }
  if (!enabled.rework) elements.reworkForm.hidden = true;
  elements.acceptButton.disabled = state.busyAction !== "";
  elements.reworkSubmit.disabled = state.busyAction !== "";
}

function startPolling(taskId) {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  state.pendingTaskId = taskId;
  setConnection("busy", "运行中");
  state.pollTimer = window.setInterval(() => {
    if (!state.pendingTaskId || state.busyAction) return;
    void pollTask(state.pendingTaskId);
  }, POLL_INTERVAL_MS);
}

function stopPolling() {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  state.pollTimer = 0;
  state.pendingTaskId = null;
}

async function pollTask(taskId) {
  if (state.pollInFlight) return;
  state.pollInFlight = true;
  try {
    const detail = requireDetail(await request(`${API_TASKS}/${encodeURIComponent(taskId)}`));
    if (state.pendingTaskId !== taskId || state.busyAction) return;
    renderTask(detail);
    if (ACTIVE_STAGES.has(detail.stage)) {
      setConnection("busy", "运行中");
      return;
    }
    stopPolling();
    await loadTasks({silent:true});
    setConnection("ok", "已更新");
  } catch (error) {
    if(state.pendingTaskId!==taskId)return;
    stopPolling();
    setConnection("error", "轮询失败");
    displayError(error.message);
  } finally { state.pollInFlight=false; }
}

/** Keep native disclosure elements alive while provider text changes. */
const processNodes = new Map();
let displayedConversation = '';
function node(tag, cls, text) {
  const e=document.createElement(tag); if(cls)e.className=cls; if(text)e.textContent=text; return e;
}
/** Format completed answers using text nodes, including code that contains HTML. */
function formatAnswer(element,text){
  const fragment=document.createDocumentFragment();
  let list=null,paragraph=null,code=null,fence='',codeLines=[];
  function inline(parent,line){
    for(const part of line.split(/(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*)/g)){
      if(part.startsWith('**')&&part.endsWith('**')&&part.length>4)parent.append(node('strong','',part.slice(2,-2)));
      else if(part.startsWith('\x60')&&part.endsWith('\x60')&&part.length>2)parent.append(node('code','',part.slice(1,-1)));
      else parent.append(document.createTextNode(part));
    }
  }
  for(const line of text.split(/\r?\n/)){
    const marker=/^\s{0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if(code){
      if(marker&&marker[1].startsWith(fence)&&!marker[2].trim()){code.textContent=codeLines.join('\n');code=null;}
      else codeLines.push(line);
      continue;
    }
    if(marker){
      fence=marker[1];codeLines=[];code=node('code');const block=node('pre');block.append(code);fragment.append(block);list=null;paragraph=null;continue;
    }
    const point=/^\s*(?:([-*+])|(\d+)[.)])\s+(.+)$/.exec(line);
    if(point){
      const tag=point[1]?'UL':'OL';
      if(!list||list.tagName!==tag){list=node(tag);if(tag==='OL')list.start=Number(point[2]);fragment.append(list);}
      const item=node('li');inline(item,point[3]);list.append(item);paragraph=null;continue;
    }
    list=null;
    if(!line.trim()){paragraph=null;continue;}
    const heading=/^#{1,6}\s+(.+)$/.exec(line);
    if(heading){const title=node('h3');inline(title,heading[1]);fragment.append(title);paragraph=null;continue;}
    if(!paragraph){paragraph=node('p');fragment.append(paragraph);}else paragraph.append(document.createTextNode('\n'));
    inline(paragraph,line);
  }
  if(code)code.textContent=codeLines.join('\n');
  element.replaceChildren(fragment);
}

function renderProcess(task) {
  const container=document.getElementById('process-turns');
  if(displayedConversation!==task.id){ container.replaceChildren(); processNodes.clear(); displayedConversation=task.id; }
  for(const turn of task.processTurns ?? []) {
    let view=processNodes.get(turn.id);
    const pref='zhiheng.fold.'+turn.id;
    if(!view){
      if(turn.question){const user=node('div','message user-message followup-message');user.append(node('div','message-author','你'),node('pre','',turn.question));container.append(user);}
      const row=node('section','model-turn');const heading=node('div','turn-heading');const model=node('span','turn-model');
      heading.append(node('span','','Trutina'),model);
      const disclosure=node('details','turn-process');const trigger=node('summary','');const content=node('div','process-content');const hint=node('p','summary-hint');
      const answer=node('div','answer-body');const usage=node('details','turn-usage');usage.hidden=true;
      usage.append(node('summary'),node('p'));disclosure.append(trigger,content,hint);row.append(heading,disclosure,answer,usage);container.append(row);
      trigger.addEventListener('click',()=>sessionStorage.setItem(pref,disclosure.open?'closed':'open'));
      view={model,disclosure,trigger,content,hint,answer,usage,items:new Map(),lastStatus:''};processNodes.set(turn.id,view);
    }
    const active=turn.status==='active';const items=turn.items??[];
    view.model.textContent=(turn.role==='executor'?'执行席':'分析席')+' · '+(turn.modelId||'默认模型');
    const elapsed=Math.max(0,Math.round(((turn.endedAt?Date.parse(turn.endedAt):Date.now())-Date.parse(turn.startedAt))/1000));
    const visible=items.filter(i=>i.kind!=='answer');const status={active:'进行中',done:'已完成',interrupted:'已中断',error:'遇到问题'}[turn.status];
    view.trigger.textContent=`思考与执行 · ${status} · ${elapsed} 秒`;
    if(view.lastStatus!==turn.status){const manual=sessionStorage.getItem(pref);view.disclosure.open=manual?manual==='open':active;view.lastStatus=turn.status;}
    for(const item of visible){
      let entry=view.items.get(item.id);
      if(!entry){const box=node('div','proc-entry');const caption=node('small','');const body=node('pre','');box.append(caption,body);view.content.append(box);entry={caption,body};view.items.set(item.id,entry);}
      entry.caption.textContent=({summary:'推理摘要',tool:'工具调用',note:'模型说明'}[item.kind]??'活动')+(item.kind==='tool'?' · '+({active:'执行中',done:'完成',error:'失败'}[item.status]??''): '');
      if(entry.body.textContent!==item.text)entry.body.textContent=item.text;
    }
    view.hint.hidden=visible.some(i=>i.kind==='summary');
    view.hint.textContent=active?'等待公开推理摘要…':'本轮未收到模型公开的推理摘要。';
    const text=turn.answer || items.filter(i=>i.kind==='answer').map(i=>i.text).join('\n');
    if(view.answerText!==text||view.answerFinal===active){
      if(active)view.answer.textContent=text;else formatAnswer(view.answer,text);
      view.answerText=text;view.answerFinal=!active;
    }
    if(turn.usage && view.usage.hidden){
      const u=turn.usage,b=turn.billing;
      const cost=Number.isFinite(b?.costUSD)?(b.source==='gateway'?'网关金额':'估算金额')+' $'+b.costUSD.toFixed(6):'费用未知';
      view.usage.firstElementChild.textContent=u.totalTokens.toLocaleString('zh-CN')+' tokens · '+cost;
      view.usage.lastElementChild.textContent='输入 '+u.input+' · 输出 '+u.output+' · 缓存读取 '+u.cacheRead+' · 缓存写入 '+u.cacheWrite;
      view.usage.hidden=false;
    }
  }
}

/** Append stable, independently expandable before/after panels for confirmed host writes. */
function syncExplorer() {
  const task=state.selectedTask;
  window.harnessExplorer.update({project:task?.project||elements.projectInput.value.trim(),task,request});
}
window.harnessMedia = async body => {
  const response=await fetch('/api/explorer/media',{method:'POST',headers:{Authorization:'Bearer '+requireCapabilityKey(),'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!response.ok)throw new Error((await response.json()).error||'媒体读取失败');
  return response.blob();
};

/** Use native controls for panel resizing on compact displays and remember explicit choices. */
function setPanel(name, closed, remember=true) {
  document.body.classList.toggle(name+'-closed',closed);
  document.getElementById(name==='rail'?'sidebar-toggle':'inspector-toggle').setAttribute('aria-expanded',String(!closed));
  if(remember)sessionStorage.setItem('zhiheng.panel.'+name,closed?'closed':'open');
}

function openApprovalDialog() {
  const detail = state.selectedTask;
  if (!detail) return;
  elements.approvalProject.textContent = String(detail.project ?? "—");
  elements.approvalSpec.firstElementChild.textContent = formatJson(detail.spec);
  displayList(elements.approvalFiles, Array.isArray(detail.files) ? detail.files : [], false);
  elements.approvalDialog.returnValue = "";
  state.displayedApproval = {id:detail.id, hash:detail.specHash};
  elements.approvalDialog.showModal();
}

function renderRecentProjects() {
  const picker = elements.projectPicker;
  picker.replaceChildren(picker.options[0], ...state.recentProjects.map(project => new Option(project, project)));
  picker.value = "";
  picker.disabled = !state.recentProjects.length;
}

function requireFolderPayload(payload) {
  if (payload === null || typeof payload !== "object" || typeof payload.path !== "string" || !Array.isArray(payload.folders)) {
    throw new Error("文件夹响应格式不正确");
  }
  if (payload.parent !== null && typeof payload.parent !== "string") {
    throw new Error("文件夹父级响应格式不正确");
  }
  return payload;
}

async function loadFolder(path) {
  const payload = requireFolderPayload(await request(`${API_FOLDERS}`, {
    method: "POST",
    body: JSON.stringify({ path }),
  }));
  renderFolderOptions(payload);
  return payload;
}

function renderFolderOptions(payload) {
  state.currentFolder = payload;
  elements.folderCurrentPath.textContent = payload.path;
  elements.folderError.hidden = true;
  elements.folderUpButton.disabled = payload.parent === null;
  elements.folderOptions.replaceChildren();

  if (payload.folders.length === 0) {
    const item = document.createElement("li");
    item.className = "is-empty";
    item.textContent = "当前目录没有子文件夹";
    elements.folderOptions.append(item);
    return;
  }

  for (const folder of payload.folders) {
    if (folder === null || typeof folder !== "object" || typeof folder.name !== "string" || typeof folder.path !== "string") continue;
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = folder.name;
    button.addEventListener("click", () => {
      void loadFolder(folder.path).catch(showFolderError);
    });
    item.append(button);
    elements.folderOptions.append(item);
  }
}

function showFolderError(error) {
  elements.folderError.textContent = error instanceof Error ? error.message : String(error);
  elements.folderError.hidden = false;
}

async function openFolderDialog() {
  const initialPath = elements.projectInput.value.trim() || "E:/";
  elements.folderError.hidden = true;
  elements.folderOptions.replaceChildren();
  elements.folderCurrentPath.textContent = initialPath;
  elements.folderDialog.showModal();
  try {
    await loadFolder(initialPath);
  } catch (error) {
    showFolderError(error);
  }
}

/** Drive-letter or POSIX absolute path; the backend still enforces protected roots. */
function isAbsoluteProject(project) {
  return /^[A-Za-z]:[/\\]/.test(project) || project.startsWith('/');
}

function updateRecentProjects(project) {
  syncExplorer();
  if (!isAbsoluteProject(project)) return;
  state.recentProjects = [project, ...state.recentProjects.filter((item) => item.toLowerCase() !== project.toLowerCase())].slice(0, 8);
  renderRecentProjects();
  window.sessionStorage.setItem("recentProjects", JSON.stringify(state.recentProjects));
}

function initializeCapabilityKey() {
  const fragment = window.location.hash;
  const match = fragment.match(/(?:^#|&)key=([^&]+)/);
  if (match) {
    state.capabilityKey = decodeURIComponent(match[1]);
    window.sessionStorage.setItem("capabilityKey", state.capabilityKey);
  }
  if (!state.capabilityKey) {
    const storedKey = window.sessionStorage.getItem("capabilityKey");
    if (storedKey) state.capabilityKey = storedKey;
  }
  if (fragment) window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

function initializeRecentProjects() {
  try {
    const stored = window.sessionStorage.getItem("recentProjects");
    if (!stored) return;
    const parsed = JSON.parse(stored);
    if (Array.isArray(parsed)) {
      state.recentProjects = parsed.filter((item) => typeof item === "string").slice(0, 8);
      renderRecentProjects();
    }
  } catch {
    state.recentProjects = [];
  }
}

/** Add the chat engine's model list when it exists; the static options always stay. */
async function loadModelOptions() {
  try {
    const payload = await request("/api/chat/bootstrap");
    const models = Array.isArray(payload?.models) ? payload.models.filter((model) => typeof model?.id === "string" && model.id) : [];
    if (!models.length) return;
    const known = new Set([...elements.modelInput.options].map((option) => option.value));
    for (const model of models) if (!known.has(model.id)) { known.add(model.id); elements.modelInput.append(new Option(typeof model.label === "string" && model.label ? model.label : model.id, model.id)); }
  } catch {
    // Older hosts have no chat engine; keep the built-in options.
  }
}

function initializeApp() {
  window.H.upgradeAllSelects(document);
  initializeCapabilityKey();
  initializeRecentProjects();
  const compact=matchMedia('(max-width:780px)');
  function panels(){for(const name of ['rail','inspector']){const value=sessionStorage.getItem('zhiheng.panel.'+name);setPanel(name,value?value==='closed':compact.matches,false);}}
  panels();compact.addEventListener('change',panels);
  document.getElementById('sidebar-toggle').onclick=()=>setPanel('rail',!document.body.classList.contains('rail-closed'));
  document.getElementById('inspector-toggle').onclick=()=>setPanel('inspector',!document.body.classList.contains('inspector-closed'));
  document.getElementById('close-inspector').onclick=()=>setPanel('inspector',true);
  document.getElementById('configure-task').onclick=()=>{setPanel('inspector',false);window.harnessExplorer.showTab('overview');elements.projectInput.focus();};
  const followInput=document.getElementById('followup-input');const followForm=document.getElementById('followup-form');
  document.getElementById('cancel-run').onclick=()=>{
    const run=state.selectedTask?.activeRun;
    if(run&&!run.stopping&&!run.committing)void taskAction('cancel',{runId:run.id},'cancel');
  };
  followForm.onsubmit=async event=>{event.preventDefault();const question=followInput.value.trim();if(!question||state.busyAction)return; const sent=await taskAction('followup',{question},'followup'); if(sent)followInput.value='';};
  followInput.addEventListener('keydown',event=>{if(event.ctrlKey&&event.key==='Enter'&&!event.isComposing){event.preventDefault();followForm.requestSubmit();}});

  elements.newTaskForm.addEventListener("submit", createTask);
  elements.promptInput.addEventListener('keydown',event=>{if(event.ctrlKey&&event.key==='Enter'&&!event.isComposing){event.preventDefault();elements.newTaskForm.requestSubmit();}});
  const switchKind = () => { for (const row of [elements.casesInput.closest('.field-row'), document.getElementById('strict-options')]) row.hidden = elements.kindInput.value !== 'large'; };
  elements.kindInput.addEventListener('change',switchKind);
  switchKind();
  document.getElementById('new-task-button').addEventListener('click', () => {
    if (state.busyAction) return;
    stopPolling(); state.selectionRequest=null; state.selectedTask=null;
    window.sessionStorage.removeItem('selectedTask'); document.body.classList.remove('has-task');
    elements.selectedTask.hidden=true;document.getElementById('inspector-title').textContent='项目与范围';if(compact.matches)setPanel('rail',true,false);
    elements.promptInput.value=''; elements.filesInput.value=''; elements.casesInput.value='';
    syncExplorer();window.harnessExplorer.showTab('overview');setFormStatus(''); setButtonStates(); elements.promptInput.focus();
  });
  elements.folderPicker.addEventListener("click", () => void openFolderDialog());
  elements.folderUpButton.addEventListener("click", () => {
    const parent = state.currentFolder?.parent;
    if (typeof parent === "string") void loadFolder(parent).catch(showFolderError);
  });
  elements.folderUseButton.addEventListener("click", () => {
    const project = elements.folderCurrentPath.textContent;
    elements.projectInput.value = project;
    updateRecentProjects(project);
    elements.folderDialog.close();
  });
  elements.projectInput.addEventListener("change", () => updateRecentProjects(elements.projectInput.value.trim()));
  elements.projectPicker.addEventListener("change", () => {
    elements.projectInput.value = elements.projectPicker.value;
    elements.projectInput.dispatchEvent(new Event("change", { bubbles: true }));
  });
  elements.refreshButton.addEventListener("click", () => {
    if (state.selectedTask) void selectTask(state.selectedTask.id);
    else void loadTasks();
  });
  elements.loadTasksButton.addEventListener("click", () => void loadTasks());
  elements.approveButton.addEventListener("click", openApprovalDialog);
  elements.runButton.addEventListener("click", () => void taskAction("run", {}, "run"));
  elements.verifyButton.addEventListener("click", () => void taskAction("verify", {}, "verify"));
  elements.reconcileButton.addEventListener("click", () => void taskAction("reconcile", {}, "reconcile"));
  elements.reworkButton.addEventListener("click", () => {
    elements.reworkForm.hidden = false;
    elements.reworkNoteInput.focus();
  });
  elements.reworkForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const note = elements.reworkNoteInput.value.trim();
    if (!note) { elements.reworkNoteInput.focus(); return; }
    if (await taskAction("rework", { note }, "rework")) { elements.reworkNoteInput.value = ''; elements.reworkForm.hidden = true; }
  });
  elements.acceptFormToggle.addEventListener("click", () => {
    elements.acceptForm.hidden = false;
    elements.acceptNoteInput.focus();
  });
  elements.acceptForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const note = elements.acceptNoteInput.value.trim();
    if (!note) {
      elements.acceptNoteInput.focus();
      return;
    }
    void taskAction("accept", { note }, "accept");
  });

  elements.approvalDialog.addEventListener("close", () => {
    if (elements.approvalDialog.returnValue === "approve" && state.displayedApproval?.id === state.selectedTask?.id) {
      void taskAction("approve", { specHash: state.displayedApproval.hash }, "approve");
    }
    elements.approvalDialog.returnValue = "";
  });

  setButtonStates();
  updateRecentProjects(elements.projectInput.value.trim());
  if (state.capabilityKey) void loadModelOptions();
  if (state.capabilityKey) void loadTasks().then((tasks) => {
    const selected = window.sessionStorage.getItem('selectedTask');
    if (tasks.some((task) => task.id === selected)) void selectTask(selected);
    else if (tasks.length) void selectTask(tasks[0].id);
  });
  else setConnection("idle", "未连接");
}

initializeApp();
