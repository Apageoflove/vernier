// Keep hard constraints in a draft stable across generation and subsequent manual edits.
export const MAX_DRAFT_BYTES = 8192;

/** Bound both local validation work and the text allowed to leave the composer. */
export function validDraft(text: unknown): text is string {
  return typeof text === 'string' && text.length <= MAX_DRAFT_BYTES && !!text.trim() &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text) && Buffer.byteLength(text) <= MAX_DRAFT_BYTES;
}

// Share the existing lexical rule with the surrounding subject/action check below.
const negation = /(?:不|(?<![分告类个区识特])别|严禁|禁止|勿|无需|无须|未|避免|拒绝|\b(?:no|not|never|without|cannot|\w+n['’]t)\b)[^，。；、！？,;!?\r\n]*/giu;

// Match whole occurrences in order. Sets would silently lose duplicate limits or image references.
const guards: [RegExp, string][] = [
  [/@(?:图片|附件|文件|视频|图)\d+|@[^\s，。；、！？,;!?"'<>]+/gu, '附件引用或顺序已变化'],
  [/(?:(?:[<>]=?|[≥≤≈=±￥¥$€])\s*)?[+−-]?\p{Nd}+(?:[.,]\p{Nd}+)*(?:[eE][+-]?\d+)?(?:[ \t]*(?:[%％‰]|毫秒|分钟|小时|秒|天|次|元|万|亿|(?:ms|s|min|h|[kmgt]i?b|tokens?|px|hz)\b))?/giu, '数字、符号、单位或顺序已变化'],
  // Protect the instruction following a negation too, so moving “不要” to a different action is rejected.
  [negation, '否定条件已变化'],
  // Quoted paths can contain spaces. For bare paths also keep relative names, UNC and URLs intact.
  // Start scanning each path segment once, even for long continuous identifiers.
  [/"[^"\r\n]*[/\\][^"\r\n]*"|'[^'\r\n]*[/\\][^'\r\n]*'|(?:https?:\/\/|[a-z]:[/\\]|\\\\|(?:\.{1,2}|~)?[/\\]|(?<![\p{L}\d_.-])[\p{L}\d_.-]+[/\\])[^\s，。；、！？,;!?"'\x60<>]+|(?<![\w.-])[\w.-]+\.[a-z][\w-]*\b/giu, '路径或文件名已变化'],
];

// Protect each whole dependency, including the actor and the action on both sides of a comma.
const permission = /确认|许可|批准|审批|同意|授权|放行|准许|允许|可以|征得|获准|等我|待我|仅|只(?!有|要)|\b(?:allow(?:ed)?|authori[sz]\w*|approv\w*|consent|confirm\w*|permission|only)\b/iu;
const condition = /如果|假如|若|除非|否则|只要|只有|前提|一旦|直到|才|时(?=[，,：:\s]|$)|\b(?:if|unless|otherwise|until|when|provided|once|except)\b/iu;
const stage = /先|再|然后|随后|接着|最后|阶段|步骤|第[一二三四五六七八九十百零\d]+步|[之以][前后]|(?<!当)[前后](?!端|台|缀|续|景|者|言|面|果|勤)|\b(?:first|next|then|finally|before|after|stage|phase|step)\b/iu;

/** Keep independent prose editable, but anchor sensitive sentences to their original positions. */
function protectedSentences(text: string): string[] {
  // Splitting at "1. " would detach the number from its action. Keep numbered steps together.
  if (/^\s*(?:\d+|[一二三四五六七八九十]+)[.、)）](?!\d)/mu.test(text)) return [text.trim()];
  // Preserve a question mark so a request for permission cannot become a statement.
  const sentences = text.split(/[。！!]+|(?<=[？?])|\.(?=\s|$)/u).map(s => s.trim()).filter(Boolean);
  const protectedParts: string[] = [];
  for (const [index, sentence] of sentences.entries()) {
    const dependency = permission.test(sentence) || condition.test(sentence) || stage.test(sentence);
    if (!dependency && !sentence.match(negation)) continue;
    // A courtesy prefix is harmless on an existing step. Do not strip the subject of a request for consent.
    const value = dependency ? sentence.replace(/^请(?=先)/u, '')
      : sentence.replace(/^(请?)(?:逐项|分别)(?=核对|检查|说明|重写)/u, '$1');
    protectedParts.push(index + ':' + value);
    // An isolated prerequisite can govern the following sentence, e.g. “先征得同意。发布到测试环境。”
    if (dependency) protectedParts.push(sentences[index + 1] ?? '');
  }
  return protectedParts;
}

/** Return a safe explanation rather than exposing any rejected model output. */
export function checkPromptDraft(original: string, proposal: string): string | null {
  if (!validDraft(original) || !validDraft(proposal)) return '草稿为空、过长或含控制字符';
  for (const [pattern, reason] of guards) {
    const before = original.match(pattern) ?? [];
    const after = proposal.match(pattern) ?? [];
    if (before.length !== after.length || before.some((part, index) => part !== after[index])) return reason;
  }
  const before = protectedSentences(original);
  const after = protectedSentences(proposal);
  if (before.length !== after.length || before.some((value, i) => value !== after[i]))
    return '前置许可、条件、否定对象或执行顺序已变化，请保留原句';
  return null;
}
