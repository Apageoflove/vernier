/** Bind trusted operator capabilities to a single frozen task before creating any engine or client. */
import { createHash } from 'node:crypto';
import { freezePlan } from './route-paired.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const id = value => typeof value === 'string' && /^[\w.-]{1,160}$/u.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;

/** Reject Windows devices, alternate streams, dot components, aliases and inherited operational configuration. */
function safePath(path) {
  return typeof path === 'string' && path.split('/').every(s => /^[\w-][\w.-]*$/u.test(s)
    && !/\.$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|^agents\.md$/iu.test(s));
}

/** Hash the actual bytes of all inputs. The registration pins creation paths and the manual role separately. */
export function snapshotHash(files) {
  return hash(JSON.stringify(Object.fromEntries(Object.keys(files).sort().map(k => [k, files[k]]))));
}

/** The Pi wire ID can be service-qualified, e.g. a Magpie registration of an already pinned model. */
function priced(grant, info, slot, budget) {
  const [term] = grant?.terms ?? [];
  const price = info?.pricing;
  if (!term || grant.terms.length !== 1 || !price || info.id !== slot.modelId || info.toolCall !== true
    || ![price.prompt, price.completion].every(n => Number.isFinite(n) && n >= 0)) return false;
  const wire = term.provider + '/' + term.id;
  const actual = slot.modelId.split('/')[1];
  const prices = budget.prices;
  return (wire === slot.modelId || (term.provider === 'magpie' && term.id === slot.modelId))
    && [slot.modelId, actual].includes(term.served) && grant.models?.length === 1 && grant.models[0] === wire
    && count(term.nanoUSDPerToken) && term.nanoUSDPerToken >= Math.ceil(Math.max(price.prompt, price.completion) * 1e9)
    && term.nanoUSDPerToken <= Math.max(prices.inputPerMillion, prices.outputPerMillion) * 1000
    && price.prompt * 1e6 <= prices.inputPerMillion && price.completion * 1e6 <= prices.outputPerMillion;
}

/** Only the trusted caller can supply the external commitment, active grant and atomic ticket consumer. */
export async function admitCell(input, host) {
  const { plan, index, scenario, ticket } = structuredClone(input);
  const frozen = freezePlan(plan);
  const slot = frozen.order[index];
  if (!Number.isSafeInteger(index) || !slot || frozen.digest !== host?.commitment
    || slot.pipelineHash !== host.pipelineHash || slot.catalogHash !== host.catalogHash
    || slot.budgetHash !== host.budgetHash || !digest(host.buildHash) || !digest(host.policyHash)
    || typeof host.consumeTicket !== 'function' || typeof host.verify !== 'function'
    || typeof host.isActive !== 'function' || typeof host.models?.register !== 'function') {
    throw new Error('拒绝未绑定的配对计划、预算或宿主');
  }
  const task = plan.tasks.find(t => t.projectId === slot.projectId && t.taskId === slot.taskId);
  const { spec, fixture } = scenario ?? {};
  const files = Object.keys(fixture ?? {});
  const writable = task.writePaths;
  if (typeof spec !== 'string' || !spec.trim() || hash(spec) !== task.specHash
    || !fixture || Array.isArray(fixture) || typeof fixture !== 'object' || snapshotHash(fixture) !== task.snapshotHash
    || files.some(path => typeof fixture[path] !== 'string') || !Array.isArray(writable)
    || new Set(writable).size !== writable.length || !id(task.manualExpert)) throw new Error('拒绝缺失或变化的任务规格');
  const paths = [...new Set([...files, ...writable])];
  if (!paths.every(safePath) || new Set(paths.map(p => p.toLowerCase())).size !== paths.length) {
    throw new Error('拒绝不安全的任务路径');
  }
  const grant = structuredClone(host.grant);
  const info = structuredClone(host.models.get(slot.modelId));
  const budget = plan.budget;
  if (!grant || !id(grant.id) || !id(grant.scope) || !count(grant.until) || grant.until <= Date.now()
    || !priced(grant, info, slot, budget) || !count(grant.requests) || !grant.requests
    || ((plan.source !== 'synthetic' || grant.terms[0].nanoUSDPerToken > 0) && typeof host.receipt !== 'function')
    || grant.requests > budget.maxRequestsPerTask || !count(grant.tokens) || !grant.tokens
    || grant.tokens > grant.requests * (budget.inputTokens[1] + budget.outputTokens[1])
    || !count(grant.microUSD) || grant.microUSD > Math.floor(frozen.estimate.remaining.costUSD * 1e6)
    || !grant.main?.requests || !grant.main.tokens
    || ['requests', 'tokens', 'microUSD'].some(k => !count(grant.main[k]) || grant.main[k] > grant[k])) {
    throw new Error('拒绝无效授权、未知计价或越界预算');
  }
  // priced() pins models[0] to the actual wire, which may differ from the catalog ID.
  const ceiling = Object.hasOwn(budget, 'maxContinuationAttempts') ? budget.maxContinuationAttempts : 0;
  if (Object.hasOwn(grant, 'relay') || (ceiling > 0
    ? !Object.hasOwn(grant, 'continuationModel') || grant.continuationModel !== grant.models[0]
      || typeof host.reserveContinuation !== 'function'
    : Object.hasOwn(grant, 'continuationModel') || host.reserveContinuation !== undefined)) {
    throw new Error('拒绝未绑定的同模型续写或换模授权');
  }
  const binding = Object.freeze({ projectId: slot.projectId, index, commitment: frozen.digest, buildHash: host.buildHash,
    policyHash: host.policyHash, budgetHash: slot.budgetHash, grantId: grant.id, scope: grant.scope });
  if (!id(ticket?.id) || !count(ticket.until) || ticket.until <= Date.now() || ticket.until > grant.until
    || Object.entries(binding).some(([k, v]) => ticket[k] !== v) || host.isActive(binding) !== true
    || await host.consumeTicket(Object.freeze(ticket), binding) !== true) throw new Error('拒绝缺失、过期、不匹配或已核销的验收票');
  return { slot, task, spec, fixture, grant, info, budget, binding, until: ticket.until, source: plan.source };
}
