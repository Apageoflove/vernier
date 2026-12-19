/** Exercise Svelte settings drafts and actual submitted values against an offline transport. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { generalDiff } from '../../presentation/settings-state.ts';
import { settingsView } from './next-retrieve-fixture.mjs';

/** Require the real control to be present before driving an editor. */
function required<T extends Element>(node:T|null|undefined):T {
  assert.ok(node, 'expected a rendered resource control');
  return node;
}

/** Give each editor its own revision and a field that must never be sent. */
const initial = () => ({ theme: 'dark', engine: { turnBudgetTokens: 4, fallbackAfter: 2 }, bot: { token: 'secret' } });

test('general edits compare only touched keys from the render, advancing only acknowledged keys', async t => {
  const requests: Array<Record<string, unknown>> = [];
  const settings = initial();
  const { H, find, state, tick, enter, button } = await settingsView(t, null, {settings}, {
    settings: async (body: {theme?: string, engine?: object}, original: unknown) => {
      requests.push(structuredClone({ ...body, __base: original }));
      if (body.theme) throw Object.assign(new Error('changed'), { status: 409 });
      return { theme: 'system', engine: { ...settings.engine, ...body.engine } };
    },
  });
  H.settings.open('general');
  await tick();
  state.settings.theme = 'light';
  const messages: string[] = [];
  for (const budget of ['7', '9']) {
    enter(required(find<HTMLInputElement>('input[max="1000000000"]')), budget, 'change');
    await tick();
    messages.push(required(find('.set-content .row [role=status]')).textContent);
  }
  required(button('浅色')).click();
  await tick();
  messages.push(required(find('.set-content .row [role=status]')).textContent);
  assert.deepEqual(requests[0].__base, { engine: { turnBudgetTokens: 4, fallbackAfter: 2 } });
  assert.deepEqual(requests[1].__base, { engine: { turnBudgetTokens: 7, fallbackAfter: 2 } });
  assert.deepEqual(requests[2].__base, { theme: 'dark' });
  assert.doesNotMatch(JSON.stringify(requests), /secret/);
  assert.match(messages[0], /下一|下次/);
  assert.match(messages.at(-1)!, /冲突|重新读取/);
  assert.equal(state.settings.theme, 'system');
});

test('restore projects leaf-level differences only and leaves unrelated or privileged fields out', () => {
  const state = { settings: initial() };
  const result = generalDiff(state.settings, { theme: 'system', engine: { turnBudgetTokens: 0, fallbackAfter: 9 },
    bot: { token: 'private' }, permission: 'all' });
  assert.deepEqual(structuredClone(result.patch), { theme: 'system', engine: { turnBudgetTokens: 0 } });
  assert.match(result.lines.join(' '), /4.*0/);
  assert.doesNotMatch(JSON.stringify(result), /private|permission|fallbackAfter/);
  assert.deepEqual(structuredClone(generalDiff(state.settings, { theme: 'dark' }).patch), {});
});

test('named resource form preserves a conflicting draft and sends the item revision', async t => {
  const writes: unknown[] = [];
  const { find, enter, tick, fire } = await settingsView(t, 'SettingsResource', {
    kind:'usage', title:'视图', hint:'', capture: () => ({ data: { days: '30' } })
  }, {
    settingsResource: async (action: string, body: unknown) => {
      if (action === 'list') return { items: [{ id: 'abc', name: '原名', revision: 7, archived: false, data: { days: '7' } }] };
      writes.push(structuredClone({ action, body }));
      throw Object.assign(new Error('修订冲突'), { status: 409 });
    }
  });
  enter(required(find<HTMLSelectElement>('[name=resource]')), 'abc', 'change');
  await tick();
  const name = required(find<HTMLInputElement>('[name=name]'));
  enter(name, '新名');
  fire(required(find<HTMLFormElement>('form.resource-editor')), 'submit');
  await tick();
  assert.deepEqual(writes, [{ action: 'update', body: { kind: 'usage', id: 'abc', expectedRevision: 7, name: '新名' } }]);
  assert.equal(name.value, '新名');
  assert.match(required(find('[role=status]')).textContent, /冲突/);
});

test('general, usage, agents and policy attach to their own resources without mutating the ledger or policy', async t => {
  const kinds = new Set<string>();
  const writes: unknown[] = [], policies: unknown[] = [];
  const { H, tick, enter, find, fire, button } = await settingsView(t, null, {}, {
    settingsResource: async (action:string, body:{kind:string}) => {
      kinds.add(body.kind);
      if (action === 'list') return { items:[{ id:'saved', name:'已有项', revision:7, data:{description:'说明'} }] };
      writes.push(structuredClone({action,body}));
      return { item:{ id:'saved' } };
    },
    insightsGet: async () => { throw Error('offline'); },
    supervisorPolicy: async (patch:unknown) => {
      policies.push(patch);
      return { revision: 3, policy: { mode: 'locked', modelAllowlist: [], tierModels: {}, maxParallel: 3 } };
    },
  });
  H.state.convs.clear();
  H.state.agents = H.state.models = [];
  H.current = () => null;
  for (const section of ['general','usage-center','agents','supervisor']) {
    H.settings.open(section);
    await tick();
    if(section==='usage-center'){ fire(required(button('规则')),'click'); await tick(); }
    const form = find('.set-content form.resource-editor');
    assert.ok(form,section);
    if (section === 'agents') {
      enter(required(form.querySelector<HTMLSelectElement>('[name=resource]')),'saved','change');
      await tick();
      const actions = [...form.querySelectorAll('button')].map(el=>el.textContent.trim());
      assert.deepEqual(actions,['保存修改','复制','归档','重新读取']);
    } else if (section !== 'general') {
      enter(required(form.querySelector<HTMLInputElement>('[name=name]')),'筛选');
      fire(form,'submit');
      await tick();
    }
  }
  assert.deepEqual([...kinds].sort(), ['general', 'policy', 'role', 'usage']);
  assert.deepEqual(writes, [
    {action:'create', body:{kind:'usage',name:'筛选',data:{days:'371',channel:'',agent:'',model:''}}},
    {action:'create', body:{kind:'policy',name:'筛选',sourceRevision:3}},
  ]);
  assert.deepEqual(policies,[undefined]);
});

test('changing restore scope is not a draft and successful writes cannot repeat after failed readback', async t => {
  let creates = 0;
  const { find, enter, tick, fire } = await settingsView(t, 'SettingsResource', {
    kind:'general', title:'预设', hint:'', capture: () => ({ capture: true })
  }, {
    settingsResource: async (action: string) => {
      if (action === 'list') {
        if (creates) throw Error('offline');
        return { items: [], defaults: { theme: 'system' } };
      }
      creates++;
      return { item: { id: 'new' } };
    }
  });
  const form = required(find<HTMLFormElement>('form.resource-editor'));
  enter(required(find<HTMLSelectElement>('[name=restoreScope]')), 'theme', 'change');
  await tick();
  assert.equal(form.dataset.dirty, 'false');
  enter(required(find<HTMLInputElement>('[name=name]')), '备份');
  await tick();
  assert.equal(form.dataset.dirty, 'true');
  fire(form, 'submit');
  await tick();
  fire(form, 'submit');
  await tick();
  assert.equal(creates, 1);
  assert.match(required(form.querySelector('[role=status]')).textContent, /已保存.*回读失败/);
});
