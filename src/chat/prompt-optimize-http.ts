// Draft-only POST routes for the authenticated Workbench dispatcher.
import type { ChatHttpHelpers } from './http.ts';
import { checkPromptDraft } from './prompt-draft.ts';
import { PromptInputError, type PromptOptimizer } from './prompt-optimize.ts';

const path = '/api/chat/prompt-optimize';

/** Keep local edit validation separate from the only endpoint that may incur usage. */
export async function handlePromptOptimizeRequest(optimize: PromptOptimizer, pathname: string, method: string,
  h: ChatHttpHelpers): Promise<boolean> {
  const validate = pathname === path + '/validate';
  if (!validate && pathname !== path) return false;
  if (method !== 'POST') return h.fail(405, 'method not allowed');
  const body = await h.readJson(64 * 1024);
  const studio=!!body && typeof body==='object' && Object.hasOwn(body,'target');
  const voice=!!body&&!validate&&!studio&&body.voicePolish===true;
  const fields = validate ? ['text', 'proposal'] : ['text', 'modelId', 'confirmBilling',...(voice?['voicePolish']:[]),...(studio?['target','context']:[])];
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.text !== 'string' ||
      Object.keys(body).some(key => !fields.includes(key)) || !fields.every(key => Object.hasOwn(body, key)))
    return h.fail(400, '草稿请求字段无效');
  if (validate) {
    if (typeof body.proposal !== 'string') return h.fail(400, '建议必须是文本');
    await h.send({ reason: checkPromptDraft(body.text, body.proposal) });
    return true;
  }
  if (typeof body.modelId !== 'string' || body.confirmBilling !== true)
    return h.fail(400, '请独立选择优化模型并确认本次调用');
  if(studio && (typeof body.target!=='string'||!body.target.trim()||body.target.length>300||
      typeof body.context!=='string'||Buffer.byteLength(body.context)>8192))return h.fail(400,'共创上下文超长或目标无效');
  let result;
  try {
    result = await optimize({ modelId: body.modelId, text: body.text, confirmBilling: true, ...(voice?{voicePolish:true}:{}), ...(studio?{target:String(body.target),context:String(body.context)}:{}) });
  } catch (error) {
    if (error instanceof PromptInputError) return h.fail(400, error.message);
    return h.fail(500, '优化服务暂不可用');
  }
  await h.send(result);
  return true;
}
