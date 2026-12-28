/** Project out a paired language direction in memory. Neither the calibration set nor the stored vectors contain user-derived training data. */
import { createHash } from 'node:crypto';
import { kernelFor } from './native-kernel.ts';
const nativeKernel = kernelFor('alignment');
import type { KnowledgeEmbedder } from './knowledge-vector.ts';

// Original everyday translations. Neither task queries nor retrieved documents are calibration inputs.
const anchors = [
  ["小猫蜷在沙发上睡觉。","A kitten is curled up asleep on the sofa."],
  ["他在早餐时喝了一杯热牛奶。","He drank a glass of warm milk at breakfast."],
  ["我把钥匙放进外套的口袋里。","I put the keys in my coat pocket."],
  ["窗户旁边摆着一把旧椅子。","There is an old chair by the window."],
  ["明天早上我们一起去市场买菜。","We will go to the market together tomorrow morning to buy vegetables."],
  ["这条小路穿过村子通向河边。","This path leads through the village to the river."],
  ["妈妈给妹妹织了一条红围巾。","Mother knitted a red scarf for my younger sister."],
  ["雨停之后，孩子们又回到院子里玩。","The children went back to play in the yard after the rain stopped."],
  ["桌子上还有半个苹果。","Half an apple is still on the table."],
  ["邻居在门口向我挥手。","My neighbour waved to me from the doorway."],
  ["爷爷喜欢坐在树下听收音机。","Grandpa likes to sit under a tree and listen to the radio."],
  ["她每天都给朋友写一封信。","She writes a letter to a friend every day."],
  ["这张椅子比那张轻。","This chair is lighter than that one."],
  ["小狗把球带回来了。","The puppy brought the ball back."],
  ["这是谁的围裙？","Whose apron is this?"],
  ["午饭以后你想散步吗？","Would you like to go for a walk after lunch?"],
  ["你昨天为什么没来吃饭？","Why did you miss dinner yesterday?"],
  ["桌上的面包还剩多少？","How much bread is left on the table?"],
  ["你在哪儿买的这双鞋？","Where did you buy these shoes?"],
  ["你今天感觉怎么样？","How are you feeling today?"],
] as const;

type Basis = { direction: Float32Array; center: Float32Array };
type Comparison = { corrected: number[]; topic: number; subject?:number; background?:number };
export interface KnowledgeAlignment {
  modelId: string;
  prepare(queries: readonly Float32Array[], hasFocus?: boolean): ((bytes: Uint8Array) => Comparison | undefined) | undefined;
  /** Only the verified E5 basis supports asymmetric query and passage roles. */
  preparePair?(queries: readonly Float32Array[], subject?:Float32Array): ReturnType<KnowledgeAlignment['prepare']>;
}

/** Preserve Han word boundaries instead of inserting spaces between the components of a compound. */
export function topicQuery(question: string, terms: readonly string[]) {
  if (!/\p{Script=Han}/u.test(question)) return terms.join(' ') || question;
  const topic = question.replace(/如何|什么时候|是否|怎么样?|应该|可以|怎样|哪些|什么|需要|请问|[吗呢？?，。、！]/gu,'').trim();
  return topic.length >= 2 ? topic : question;
}

/** Reject weak matches in absolute terms, before a bounded cross-script ranking adjustment. */
export function evidenceTopic(forward: number, reverse: number, translation: number) {
  if (![forward,reverse,translation].every(Number.isFinite) || Math.min(forward,reverse) < 0.25) return;
  const mean = (forward+reverse)/2;
  // Cross-script role reversal can attenuate a genuine forward match. Neither score may rely on the bonus.
  if (mean < 0.30 && !(translation > 0 && forward >= 0.30)) return;
  const bonus = Math.max(0,translation - Math.max(0,forward-reverse));
  return Math.min(1,mean+bonus);
}

/** Estimate how much a passage resembles generic requests irrespective of subject.
 * The probes are fixed, never taken from the index or the user's previous questions. */
const genericRequests = [
  '应该怎么做？','这件事有什么要求？','如何使用？','什么时候可以处理？','为什么会发生这种情况？','有哪些办法可以解决问题？',
  'What are the steps?','How can I do this?','Where do I find the information?',
  'How does it work?','When is this available?','What should I do if something goes wrong?',
];

/** Strip question scaffolding in an auxiliary view only. Do not rewrite the recall query or its negation. */
export function evidenceSubject(question:string,terms:readonly string[]) {
  if (terms.length<3 || terms.some(word=>word.startsWith('zqid')) || question.length>240) return;
  const han=/\p{Script=Han}/u.test(question);
  const focus=han ? question
    .replace(/为什么|怎么样?|怎么办|什么时候|怎样|如何|哪里|哪儿|什么|几时|哪些|是否|能否|可否|应该|可以|请问|查询|查看|查到|找到|处理|办理|需要|具体|有关|关于|(?:上|下|这|那|每|前|后)(?:一|两|几)?(?:次|回|班|场|届|个|趟|批|期)|时间|日期|地方|办法|方法|告诉我/gu,'')
    .replace(/[呢吗的？?，。、！\s]/gu,'')
    : terms.filter(word=>!/^(?:do|does|did|we|you|your|my|our|would|could|should|while|please|find|check|get|look|know|make|on|about|happens?|required|best|way|action|time|date)$/iu.test(word)).join(' ');
  if(focus.length<(han?2:3) || focus===question || focus.length>200)return;
  return focus;
}

/** A language correction cannot replace a missing topic. The background adjustment
 * affects order only, never admission or the underlying stored cosine. */
export function corroboratedTopic(forward:number,reverse:number,translation:number,subject?:number,background?:number) {
  const original=evidenceTopic(forward,reverse,translation);
  if (original===undefined || subject!==undefined && !Number.isFinite(subject) ||
    background!==undefined && !Number.isFinite(background)) return;
  const mean=(forward+reverse)/2;
  if (subject!==undefined && (subject<0.25 || mean<0.30 && subject<0.30)) return;
  // Without corroborating translation evidence, a barely related subject must
  // not be rescued by a common question frame. Never reward a low background.
  if (!translation && subject!==undefined && subject<0.33 && mean<0.40) return;
  const bias=background===undefined ? 0 : Math.min(0.06,1.5*Math.max(0,background-0.18));
  return original-bias;
}

/** Cap the advantage of matching the question prefix at five topic points above the core alone. */
export function topicMean(scores: readonly number[]) {
  const [full,core] = scores;
  return core === undefined ? full! : (Math.min(full!,core+0.10)+core)/2;
}

/** Score the full question and its topic in both E5 roles, sharing only content-addressed evidence vectors. */
export async function prepareEvidence(model: KnowledgeEmbedder, basis: KnowledgeAlignment, question: string,
  terms: readonly string[], queries: readonly Float32Array[], cache: Map<string,Float32Array>) {
  if (!basis.preparePair || !queries.length || basis.modelId !== model.id || model.calibration !== 'local-e5') return;
  const core = topicQuery(question,terms);
  const variants = core === question ? [question] : [question,core];
  const topic = variants.length === 1 ? queries[0] : (await model.embed([core],'query'))[0];
  // Reuse the projection of each candidate for both original recall cosines and the full/core pair.
  const focus=evidenceSubject(question,terms);
  const subject=focus===core ? topic : focus ? (await model.embed([focus],'query'))[0] : undefined;
  const forward = topic && basis.preparePair([...queries,topic],subject);
  if (!forward) return;
  const questions = await model.embed(variants,'passage');
  if (questions.length !== variants.length) return;
  const bytes = questions.map(v => new Uint8Array(v.buffer,v.byteOffset,v.byteLength));
  /** Only small, verified evidence windows can enter this per-store cache. */
  async function reverse(body: string) {
    if (!body.trim() || body.length > 240) return;
    const key = createHash('sha256').update(model.id).update('\0').update(body).digest('hex');
    const cached = cache.get(key);
    const vector = cached ?? (await model.embed([body],'query'))[0];
    const compare = vector && basis.prepare([vector]);
    if (!compare) return;
    const scores: number[] = [];
    for (const row of bytes) {
      const score = compare(row)?.topic;
      if (score === undefined || !Number.isFinite(score)) return;
      scores.push(score);
    }
    if (!cached) {
      cache.set(key,vector);
      if (cache.size > 128) cache.delete(cache.keys().next().value!);
    }
    return topicMean(scores);
  }
  return { forward, reverse };
}

/** Reject non-finite and degenerate embeddings before cosine or projection. */
function unit(input: Float32Array, dimensions: number) {
  if (input.length !== dimensions) return;
  let squared = 0;
  for (const value of input) squared += value * value;
  if (!Number.isFinite(squared) || squared < 1e-12) return;
  const length = Math.sqrt(squared);
  return input.map(value => value / length);
}

/** Dot product of previously validated rows. */
function dot(a: Float32Array, b: Float32Array) {
  let sum = 0;
  for (let i=0;i<a.length;i++) sum += a[i]! * b[i]!;
  return sum;
}

/** Learn role-specific language offsets, since E5 encodes query and passage prompts differently. */
async function estimate(model: KnowledgeEmbedder, role: 'query' | 'passage'): Promise<Basis> {
  const center = new Float32Array(model.dimensions), difference = new Float32Array(model.dimensions);
  for (let i=0;i<anchors.length;i+=4) {
    const input = anchors.slice(i,i+4).flat();
    const vectors = await model.embed(input,role);
    if (vectors.length !== input.length) throw Error('Incomplete calibration batch');
    for (const [index,vector] of vectors.entries()) {
      const row = unit(vector,model.dimensions);
      if (!row) throw Error('Invalid calibration vector');
      for (let j=0;j<row.length;j++) {
        center[j]! += row[j]! / (2 * anchors.length);
        difference[j]! += (index % 2 ? -1 : 1) * row[j]! / anchors.length;
      }
    }
  }
  const direction = unit(difference,model.dimensions);
  if (!direction) throw Error('Unusable language direction');
  return {center,direction};
}

/** Use the projected cosine for admission and the mean-centered topic as separate ranking evidence. */
function project(vector: Float32Array, basis: Basis) {
  const {direction,center} = basis;
  const row = unit(vector,direction.length);
  if (!row) return;
  const offset = dot(row,direction);
  const projected = row.map((value,i) => value - offset * direction[i]!);
  const centered = row.map((value,i) => value - center[i]!);
  const bias = dot(centered,direction);
  const topic = unit(centered.map((value,i) => value - bias * direction[i]!),direction.length);
  const corrected = unit(projected,direction.length);
  return topic && corrected ? {topic,corrected} : undefined;
}

/** Calibrate once for the verified local encoder. Failure keeps the original retrieval path available. */
export async function trainAlignment(model: KnowledgeEmbedder): Promise<KnowledgeAlignment> {
  const query = await estimate(model,'query'), passage = await estimate(model,'passage');
  const background = new Float32Array(model.dimensions);
  for (let i=0;i<genericRequests.length;i+=4) {
    const rows=await model.embed(genericRequests.slice(i,i+4),'query');
    if (rows.length!==4) throw Error('Incomplete background batch');
    for (const row of rows) {
      const probe=project(row,query);
      if (!probe) throw Error('Invalid background vector');
      for(let j=0;j<background.length;j++)background[j]!+=probe.topic[j]!/genericRequests.length;
    }
  }
  /** Project once per candidate, including when the last query is a dedicated core view. */
  function prepare(queries: readonly Float32Array[],hasFocus = false,paired = false,subject?:Float32Array) {
      const focus=subject && project(subject,query);
      if (!queries.length) return;
      const views = queries.map(v => project(v,query));
      if (!views.every(v => v !== undefined)) return;
      const native = nativeKernel && new nativeKernel.PassageScorer(
        passage.center, passage.direction, views, paired ? background : undefined, focus?.topic);
      const score = (bytes: Uint8Array) => {
        const data = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
        const vector = new Float32Array(model.dimensions);
        for (let i=0;i<vector.length;i++) vector[i] = data.getFloat32(4*i,true);
        const position = project(vector,passage);
        if (!position) return;
        const topics = views.map(v => dot(v.topic,position.topic));
        return {...(paired ? {background:dot(background,position.topic)} : {}),
          ...(focus ? {subject:dot(focus.topic,position.topic)} : {}),corrected:views.map(v => dot(v.corrected,position.corrected)), topics};
      };
      return (bytes: Uint8Array) => {
        if (bytes.length !== model.dimensions * 4) return;
        const result = native ? native.score(bytes) : score(bytes);
        if (!result) return;
        const {topics, ...scores} = result;
        const mean = topics.reduce((n,v) => n+v,0) / topics.length;
        return {...scores,
          topic:paired ? topicMean([topics[0]!,topics.at(-1)!]) : hasFocus ? Math.min(mean,topics.at(-1)!) : mean};
      };
  }
  return { modelId:model.id, prepare, preparePair: (queries,subject) => prepare(queries,false,true,subject) };
}
