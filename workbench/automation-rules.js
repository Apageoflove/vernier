/* Form state is independent of overview refreshes. Every save uses the previewed draft and its pinned base. */
(() => {
  'use strict';
  const H = window.H;
  const h = H.h;
  const idPattern = '[A-Za-z0-9][A-Za-z0-9_.:\\-]{0,127}';
  const text = (props = {}) => h('input', { type: 'text', autocomplete: 'off', ...props });
  const identifier = (value = '', props = {}) => text({ value, required: true, pattern: idPattern, ...props });
  const integer = (value, max) => h('input', { type: 'number', value, min: 0, max, required: true });
  const label = (caption, input) => {
    input.setAttribute('aria-label', caption);
    return h('label', { class: 'automation-field' }, h('span', { text: caption }), input);
  };
  const button = (caption, onclick, props = {}) => h('button', { type: 'button', class: 'btn', text: caption, onclick, ...props });
  const select = (items, value, props = {}) => {
    const control = h('select', { class: 'input', ...props }, items.map(([id, title]) => h('option', { value: id, text: title })));
    control.value = value;
    return control;
  };
  const revision = rule => rule ? { version: rule.version, hash: rule.hash } : null;
  const same = (a, b) => a?.version === b?.version && a?.hash === b?.hash;

  H.automationRules = function mount(section, refresh) {
    let rules = [];
    let edit;
    const picker = h('select', { 'aria-label': '选择规则', onchange: () => load(find(picker.value)) });
    const existing = h('div', { class: 'automation-rule-picker', hidden: true }, picker);
    const create = button('新建规则', () => load(null));
    const body = h('div');
    section.append(h('div', { class: 'automation-actions' }, existing, create), body);
    picker.disabled = create.disabled = true;

    function find(id) { return rules.find(rule => rule.id === id) ?? null; }
    function syncPicker() {
      existing.hidden = !rules.length && !edit.base;
      picker.replaceChildren(h('option', { value: '', text: '新规则' }), ...rules.map(rule => h('option', {
        value: rule.id, text: `${rule.id} · v${rule.version} · ${rule.enabled ? '启用' : '停用'}`,
      })));
      if (edit.base && !find(edit.base.id)) picker.append(h('option', { value: edit.base.id, text: `${edit.base.id} · 已删除` }));
      picker.value = edit.base?.id ?? '';
      picker.disabled = create.disabled = edit.dirty || edit.busy;
    }

    function load(rule, message = '') {
      const ctx = edit = { base: rule, dirty: false, busy: false, receipt: null, checking: false };
      const id = identifier(rule?.id, { readOnly: !!rule });
      const enabled = h('input', { type: 'checkbox', checked: rule?.enabled ?? false });
      const source = identifier(rule?.trigger.source ?? 'workbench');
      const type = identifier(rule?.trigger.type ?? 'conversation.created');
      const project = identifier(rule?.target.project, { list: 'automation-projects' });
      const projects = h('datalist', { id: 'automation-projects' }, (H.state.projects ?? []).map(item => h('option', { value: item.id, label: item.name })));
      const role = identifier(rule?.target.role, { list: 'automation-roles' });
      const roles = h('datalist', { id: 'automation-roles' }, (H.state.agents ?? []).map(item => h('option', { value: item.name })));
      const tier = select(['T1', 'T2', 'T3'].map(value => [value, value]), rule?.target.tier ?? 'T1');
      const model = h('input', { type: 'checkbox', checked: rule?.target.dispatch === 'local.model' });
      const modelHint = h('p', { class: 'automation-meta', text: '模型生成仅使用已绑定到档位的本机供应商。Base URL 须使用 127.0.0.1 或 [::1]，API Key 和自定义请求头请留空。' });
      const recordHint = h('p', { class: 'automation-meta', text: '仅记录 local.record：项目、角色、技能和提示是审计信息。该动作不执行技能或调用模型。' });
      const instructionOptions = [['skill', '技能'], ['prompt', '提示']];
      const kind = select([...instructionOptions, ['both', '提示和技能']], rule?.target.prompt === undefined ? 'skill' : rule?.target.skill ? 'both' : 'prompt');
      const skill = identifier(rule?.target.skill);
      const prompt = h('textarea', { rows: 3, maxlength: 4096, required: true, value: rule?.target.prompt ?? '' });
      const skillField = label('技能', skill);
      const promptField = label('提示正文', prompt);
      const coalesce = integer(rule?.coalesceSeconds ?? 30, 86400);
      const hop = integer(rule?.hopLimit ?? 3, 1000);
      const actions = text({ value: rule?.approvalActions.join(', ') ?? 'local.record', placeholder: 'local.record' });
      const predicates = [];
      const conditions = h('div', { class: 'automation-conditions' });
      const addCondition = button('添加匹配条件', () => { addPredicate('', ''); changed(); });
      const status = h('p', { class: 'automation-message', role: 'status', text: message });
      const result = h('div', { 'aria-live': 'polite' });
      const conflict = h('div', { class: 'automation-conflict', hidden: true });
      const baseLabel = h('p', { class: 'automation-meta' });
      const preview = h('button', { type: 'submit', class: 'btn', text: '用近期事件干跑' });
      const save = button('确认并保存', saveRule, { class: 'btn primary' });
      const discard = button('放弃草稿', () => load(find(ctx.base?.id ?? id.value)));
      const fields = h('fieldset', { class: 'automation-editor-fields' },
        h('legend', { text: '规则内容' }),
        h('div', { class: 'automation-form-grid' }, label('规则 ID', id), label('启用规则', enabled), label('事件来源', source), label('事件类型', type)),
        h('p', { class: 'automation-meta', text: '本机事件使用 Git 提交（git / commit）、项目根目录变化（folder / changed），或定时（cron / scheduled）。定时需添加 expression 文本条件，例如 0 8 * * *，时区默认 Asia/Shanghai。' }),
        conditions, addCondition, projects, roles,
        h('div', { class: 'automation-form-grid' }, label('目标项目 ID', project), label('目标角色 ID', role), label('目标档位', tier), label('指令类型', kind),
          label('启用模型生成（需逐次审批）', model), skillField, promptField, label('合流秒数', coalesce), label('横向跳数上限', hop), label('需审批动作', actions)), recordHint, modelHint);
      model.addEventListener('input', () => {
        actions.value = model.checked ? 'local.model' : 'local.record';
        if (!model.checked && kind.value === 'both') kind.value = 'prompt';
      });
      const form = h('form', { oninput: changed, onsubmit: previewRule }, baseLabel, fields, conflict,
        h('div', { class: 'automation-actions' }, preview, save, discard), status, result);
      body.replaceChildren(form);
      for (const [key, value] of Object.entries(rule?.trigger.equals ?? {})) addPredicate(key, value);
      ctx.sync = sync;
      sync();

      function addPredicate(name, item) {
        const key = identifier(name);
        const initial = item === null ? 'null' : typeof item === 'boolean' ? String(item) : typeof item;
        const type = select([['string', '文本'], ['number', '数字'], ['true', '真'], ['false', '假'], ['null', '空值']], initial);
        const value = text({ value: item == null ? '' : String(item), maxlength: 1024 });
        const remove = button('移除', () => { predicates.splice(predicates.indexOf(row), 1); line.remove(); changed(); });
        const row = { key, type, value };
        const line = h('div', { class: 'automation-condition' }, label('条件字段', key), label('值类型', type), label('条件值', value), remove);
        predicates.push(row);
        conditions.append(line);
      }

      function current() { return find(ctx.base?.id ?? id.value); }
      function conflicted() { return !same(current(), ctx.base); }

      function sync() {
        fields.disabled = ctx.busy;
        kind.options[2].hidden = kind.options[2].disabled = !model.checked;
        skill.disabled = skillField.hidden = kind.value === 'prompt';
        prompt.disabled = promptField.hidden = kind.value === 'skill';
        actions.readOnly = model.checked;
        modelHint.hidden = !model.checked;
        recordHint.hidden = model.checked;
        for (const row of predicates) {
          row.value.disabled = !['string', 'number'].includes(row.type.value);
          row.value.parentElement.hidden = row.value.disabled;
          row.value.type = row.type.value === 'number' ? 'number' : 'text';
          row.value.step = 'any';
          row.value.required = row.type.value === 'number';
        }
        addCondition.disabled = predicates.length >= 32;
        const remote = current();
        const stale = conflicted();
        if (stale && ctx.receipt) {
          ctx.receipt = null;
          result.replaceChildren();
        }
        baseLabel.textContent = ctx.base ? `编辑基线 v${ctx.base.version} · ${ctx.base.hash}` : '新规则 · 首次保存版本 v1';
        conflict.hidden = !stale;
        if (stale) {
          const review = remote && h('details', {}, h('summary', { text: `查看当前版本 v${remote.version} · ${remote.hash}` }), h('pre', { text: JSON.stringify(remote, null, 2) }));
          const adopt = ctx.base && remote && button('使用当前版本为基线，保留草稿', () => {
            ctx.base = remote;
            ctx.dirty = true;
            status.textContent = '已更新基线。请核对草稿并重新干跑。';
            sync();
          }, { disabled: ctx.busy });
          conflict.replaceChildren(h('p', { text: '规则基线已变更。请先核对当前版本。' }), review, adopt);
        } else {
          conflict.replaceChildren();
        }
        preview.disabled = ctx.busy || ctx.checking || stale;
        save.disabled = preview.disabled || !ctx.receipt;
        discard.disabled = ctx.busy || (!ctx.dirty && !stale);
        syncPicker();
      }

      function changed() {
        ctx.dirty = true;
        ctx.receipt = null;
        status.textContent = '';
        result.replaceChildren();
        sync();
      }

      function draft() {
        const equals = Object.create(null);
        for (const { key, type, value } of predicates) {
          if (Object.hasOwn(equals, key.value)) throw new Error('匹配条件的字段不能重复。');
          equals[key.value] = { string: value.value, number: value.valueAsNumber, true: true, false: false, null: null }[type.value];
        }
        const approvalActions = actions.value.split(/[,，]/u).map(action => action.trim()).filter(Boolean);
        if (approvalActions.length > 32 || new Set(approvalActions).size !== approvalActions.length) throw new Error('审批动作需要唯一，最多 32 项。');
        return {
          id: id.value, enabled: enabled.checked, trigger: { source: source.value, type: type.value, equals },
          target: { project: project.value, role: role.value, tier: tier.value,
            ...(model.checked ? { dispatch: 'local.model' } : {}),
            ...(skill.disabled ? {} : { skill: skill.value }), ...(prompt.disabled ? {} : { prompt: prompt.value }) },
          coalesceSeconds: coalesce.valueAsNumber, approvalActions, hopLimit: hop.valueAsNumber,
        };
      }

      async function perform(operation) {
        ctx.busy = true;
        sync();
        try { await operation(); }
        catch (error) {
          status.textContent = error.message;
          if (error.status === 409) {
            ctx.receipt = null;
            result.replaceChildren();
            ctx.checking = true;
            await refresh();
          }
        } finally {
          ctx.busy = false;
          if (edit === ctx) sync();
        }
      }

      function previewRule(event) {
        event.preventDefault();
        if (preview.disabled) return;
        ctx.receipt = null;
        status.textContent = '正在干跑…';
        result.replaceChildren();
        void perform(async () => {
          const request = { expected: revision(ctx.base), draft: draft() };
          const report = await H.api.automationDryRun(request);
          if (conflicted()) return;
          ctx.receipt = { ...request, previewId: report.previewId };
          const cost = report.estimate?.cost;
          result.replaceChildren(h('p', { text: `最近 ${report.sampleCount} 条事件 · 命中 ${report.counts.ruleHits} 次 · 派发 ${report.counts.admitted} 轮 · 合流 ${report.counts.coalesced} 次` }),
            h('p', { text: `估算费用 ${cost === 0 ? '0 USD' : cost ? `${cost.amount} ${cost.currency}` : '暂无估算'}` }),
            report.truncated && h('p', { class: 'automation-meta', text: '历史样本已截断，较早事件可能改变合流结果。' }));
          status.textContent = `干跑完成。确认后保存为 v${report.nextVersion}。`;
        });
      }

      function saveRule() {
        if (save.disabled || !form.reportValidity()) return;
        const receipt = ctx.receipt;
        const candidate = draft();
        if (JSON.stringify(receipt.draft) !== JSON.stringify(candidate)) { changed(); return; }
        status.textContent = '正在保存…';
        void perform(async () => {
          const { rule: saved } = await H.api.automationSaveRule(candidate.id, receipt);
          rules = [...rules.filter(rule => rule.id !== saved.id), saved].sort((a, b) => a.id.localeCompare(b.id));
          load(saved, `已保存 ${saved.id} v${saved.version}。`);
          await refresh();
        });
      }
    }

    return { update(next) {
      rules = [...next].sort((a, b) => a.id.localeCompare(b.id));
      if (!edit) load(rules[0] ?? null);
      else {
        edit.checking = false;
        edit.sync();
      }
    } };
  };
})();
