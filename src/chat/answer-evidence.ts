/** A topical match alone cannot answer a question about a specific attribute.
 * Only veto explicit questions with no supporting value. Unknown forms retain
 * the normal ranker's verdict. Never award a hit or replace source checks here.
 */
const number = /[0-9零〇一二三四五六七八九十百千万两半]|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|hundred|thousand|once|twice|thrice|single|double|dozen)\b/iu;
const timeSpan = /(?:\d|[一二三四五六七八九十百千万两半数])\s*(?:个)?(?:毫秒|秒|分钟|小时|天|日|周|月|年|工作日|自然日|季度)|(?:当天|次日|隔天|长期|永久|无限期|不限时)|\b(?:milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|years?|forever|indefinitely|overnight|immediately|same day|next day)\b/iu;
const temporal = /当天|每天|次日|等到|.{1,6}[前后](?:才能|方可|再|开始|结束)|星期|礼拜|周[一二三四五六日天末]|[年月日号点时刻晨晚午夜季]|当场|立即|之前|之后|提前|结束后|[0-9]:[0-9]|\b(?:when|whenever|after|before|during|until|daily|weekly|monthly|noon|midnight|morning|evening|am|pm|(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may|june|july|august|september|october|november|december)\b/iu;
const agent = /(?:负责|人员|负责人|[员师家官者]|组长|队长|部长|同学|同伴|同组|由[^，。]{1,10}(?:部|处|组|房|科)|[\p{Script=Han}]{2,6}部的|同事|主管|本人|团队|部门|自行|自己|用户|客户|管理员|学生|老师|经理|小组|后勤|物业|志愿|由.{1,15}(?:来|核|签|审|处理))|\b(?:(?!three\b|other\b|number\b|after\b|under\b|over\b|before\b|water\b|either\b|every\b|order\b|paper\b)[a-z]{3,}(?:er|or|ist|ian|ee)s?|staff|stewards?|team|lead|owner|person|admin|you|they|we|users?|people|crew|office|mechanic|client|host|security|support|committee|department|by [a-z]+)\b|[A-Z][a-z]+ [A-Z][a-z]+/u;
const place = /位置|地址|(?:放|挂|存|摆|搁|贴|保管)在|(?:倒|放|移|搬|发|传|交|放回|放入)(?:回|到|入)|(?:从|根据).{1,24}(?:恢复|重建|获取|读取)|[上下边]。|处|室|区|场|楼|旁|层|台|馆|店|柜|门|站|厅|库|园|平台|网页|页面|路径|目录|邮箱|文件夹|链接|存放|[内外里]|在.{1,18}(?:取|看|查|读|下载|买|查看)|(?:发|寄|递|交|送)到|https?:|[\\/][\w.-]+[\\/]|\b(?:at|in|on|into|under|inside|outside|near|beside|behind|across|next to|from|to the|via|street|floor|road|hall|counter|desk|page|room|portal|directory|address|location)\b/iu;
const money = /[¥￥$€£元块圆]|免费|免收|不收费|无须支付|\b(?:free|no charge|waived|complimentary|usd|rmb|cny|dollars?|cents?|yuan|euros?|pounds?)\b/iu;
// Specific slots precede general quantities. A weekday does not establish a clock time.
const clockTime = /(?:[零〇一二三四五六七八九十两\d]+[点时]|[0-9]:[0-9]|正午|午夜)|\b(?:noon|midnight|o'clock|\d+\s*[ap]\.?m)\b/iu;
const constraints: readonly [RegExp, RegExp][] = [
  [/多少(?:个)?(?:时间|小时|分钟|毫秒|秒钟|天|周|个月|年)|\bhow much time\b/iu,timeSpan],
  [/几点|几时几分|\bwhat time\b/iu, clockTime],
  [/分辨率|像素|\bresolution\b/iu, /像素|分辨率|\d\s*[x×]\s*\d|\d\s*(?:dpi|ppi|px|[pk])\b/iu],
  [/什么证件|哪些证件|哪种证件|\b(?:what|which) (?:documents?|identification)\b/iu, /证件|身份证|护照|执照|凭证|工作证|学生证|工牌|胸卡|借阅证|驾驶证|许可证|\b(?:id|passports?|licen[cs]e|identification|documents?)\b/iu],
  // A yes/no availability question needs an explicit policy. A procedure can be a phone number or an email.
  [/(?:是否|能否|可否|可以|提供|支持|接受|需要).{0,5}(?:预约|预订)(?:吗|么|[?？]|$)|^(?:can|may|do|does|is|are)\b.{0,40}\b(?:reservations?|bookings?)\b/iu, /预约|预订|预定|约号|随到随办|\b(?:reserv\w+|book\w*|walk-ins?)\b/iu],
  [/线上支付|支付方式|\bpayment methods?\b/iu, /支付|付款|现金|信用卡|刷卡|\b(?:cash|payment|pay online|credit card)\b/iu],
  [/多少钱|多少元|(?:价格|费用|收费|押金|票价|租金).{0,8}(?:多少|怎么算|如何)|\b(?:how much(?! (?:extra |additional )?(?:time|space|data|water|storage))|what.{0,24}(?:price|cost|fee|deposit))\b/iu, money],
  // A recurring action can also be demand-driven. Require both target and stop condition
  // in one sentence so that an unrelated timestamp or named inspector alone cannot qualify.
  [/(?:多久|多长时间|几天)[^。！？!?.]{0,8}一次|隔多久|频率|\bhow often\b|\bhow frequently\b/iu,
    /每(?:隔|逢|个|[周日年月季天晚早一二三四五六七八九十两\d])|按(?:日|月|年|季|周)|定期|不定期|随时|按需|视情况|(?:保持|维持)[^。！？!?.]{2,32}(?:直到|直至|至[^。！？!?.]{1,24}为止)|\b(?:keep|maintain)\s+[^。！？!?.]{2,64}\buntil\b|(?:日|天|周|月|年|小时|分钟)一次|\b(?:daily|hourly|weekly|monthly|quarterly|annually|yearly|fortnightly|regularly|every (?:\w+ ){0,2}(?:days?|weeks?|months?|years?|hours?|minutes?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)|once|twice|never|as needed|on demand)\b/iu],
  [/多久|多长时间|(?<![每哪])几(?:个)?(?:小时|分钟|天|年|周)|\bhow much (?:extra |additional )?time\b|多少(?:个)?(?:小时|秒|分钟|天|年|周|月)|\bhow long\b/iu, timeSpan],
  [/多少(?:空间|容量|字节)|多大(?:空间|容量)|\bhow (?:large|big|much space)\b/iu, /字节|兆|千字|[kmgt]i?b\b|bytes?\b/iu],
  // Time intervals and file versions cannot establish a headcount or byte size.
  [/(?:多少|几)(?:个|名|位)?人(?:员)?(?:[？?]|$)|\bhow many (?:people|persons|staff members|workers)\b/iu,
    /(?:[零〇一二三四五六七八九十百千万两数\d]+[个位名]?人|单人|双人|独自|独立完成|一个人)|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|several|\d+)\s+(?:people|persons?|workers?|staff|members?|employees?|[a-z]{3,}(?:icians?|ologists?|engineers?)|engineers?|operators?|stewards?|guides?|guards?|drivers?|teachers?|volunteers?|assistants?)\b/iu],
  [/(?:文件|存档|数据包|压缩包|附件).{0,10}(?:多大|大小|体积)/iu,/字节|兆|千字|[kmgt]i?b\b|bytes?\b/iu],
  [/几[个人份名张只辆台本种次页把套]|多少|\bhow many\b/iu, number],
  [/什么时候|何时|几点|什么时段|哪天|哪一?日|哪一?年|几月|^(?:please tell me )?when\b/iu, temporal],
  [/谁|哪位|哪个部门|^(?:who|whom|whose)\b/iu, agent],
  [/哪(?:一)?台(?:服务器|设备|机器)|\bwhich (?:server|host|machine)\b/iu, /设备|主机|机器|服务器|节点|\b(?:server|host|node|machine)\b/iu],
  [/哪里|哪儿|何处|哪个地方|什么地方|哪个位置|\bwhere\b/iu, place],
];

/** Pair inference is reserved for direct questions. Passive memory injection stays cheap. */
export function asksForEvidence(query: string): boolean {
  const q = query.trim();
  return q.length <= 240 && !/[\r\n]/u.test(q) &&
    (/[?？]$/u.test(q) || constraints.some(([ask]) => ask.test(q)));
}

export function supportsAnswer(query: string, passage: string): boolean {
  const q = query.trim();
  if (q.length > 240 || /[\r\n]/u.test(q)) return true;
  const rule = constraints.find(([ask]) => ask.test(q));
  if (!rule) return true;
  // A quoted question is not an answer. Keep separate factual sentences.
  const statements = passage.split(/(?<=[。！？!?])|\r?\n/u).filter(s => !/[?？]\s*$/u.test(s)).join(' ');
  if (!rule[1].test(statements)) return false;
  return matchesSubject(q,statements);
}

/** The predicate can be right for the wrong noun. Only veto unambiguous short
 * questions. Cross-script and free prose still need the independent reranker. */
function matchesSubject(q:string,body:string) {
  // Require the differentiating qualifier when two subjects share an attribute
  // or a head noun. Elliptical answers and cross-language pairs remain eligible.
  const specific=q.match(/^([\p{Script=Han}]{2,16}?)(押金|租金|票价|售价|价格|费用|费率|容量|保质期|有效期)(?:是|为)?(?:多少|多长|多久)[？?]?$/u);
  if(specific){
    const other=body.trim().match(/^([\p{Script=Han}]{2,16}?)(押金|租金|票价|售价|价格|费用|费率|容量|保质期|有效期)(?:是|为|共|每|约|：|[0-9一二三四五六七八九十])/u);
    if(other&&specific[2]===other[2]&&!/^(?:这项|这笔|该项|上述|统一|每人|每张)/u.test(other[1]!)){
      const subject=specific[1]!.replace(/的$/u,'');
      if(!other[1]!.includes(subject)&&!subject.includes(other[1]!.replace(/的$/u,'')))return false;
    }
  }
  const location=q.match(/^where (?:is|are) (?:the |my |a |an )?([a-z-]+(?: [a-z-]+){1,4})\??$/i)?.[1];
  if(location){
    const claim=body.trim().match(/^(?:(?:the|an?|each) )?([a-z-]+(?: [a-z-]+){1,4}) (?:is|are) (?:in|on|at|under|near|inside|behind|by|kept|stored|located)\b/i)?.[1];
    if(claim){
      const terms=(s:string)=>s.toLowerCase().split(' ').map(w=>w.replace(/s$/,''));
      const a=terms(location),b=terms(claim);
      if(a.at(-1)===b.at(-1)&&!a.slice(0,-1).some(k=>b.slice(0,-1).includes(k)))return false;
    }
  }
  const phrase=q.match(/^how (?:much|often|frequently) (?:does|is|are|do) (?:a |an |the )?([a-z -]+)[?.!]?$/i)?.[1];
  if(phrase && !/\p{Script=Han}/u.test(body)){
    // Ellipsis and pronouns refer to the subject supplied by the retriever.
    // Only an explicit alternative noun phrase is counterevidence.
    const claim = body.trim().match(/^(?:(?:a|an|the|each|every) +)?([a-z-]+(?: +[a-z-]+){0,3}?) +(?:costs?|is|are|gets?|requires?|needs?|must|should)\b/i)?.[1];
    if (!claim || /^(?:it|this|that|they|these|those|there|one|we|you|i|he|she)$/i.test(claim)) return true;
    const words=phrase.toLowerCase().split(/ +/).filter(w=>w.length>2&&!/^(costs?|charged|cleaned|checked|inspected|reviewed|updated|replaced|paid|per|for|from|the|every|need|have|there|this|that|they|must|each|can)$/.test(w));
    if(words.length&&words.length<=4){
      const terms=new Set(claim.toLowerCase().split(/ +/).map(w=>w.replace(/s$/,'')));
      const found=words.filter(w=>terms.has(w.replace(/s$/,'')));
      if(!found.length||words.length===2&&found.length===1&&words[1]===found[0]&&
        terms.size>1)return false;
    }
  }
  const topic=q.match(/^([\p{Script=Han}]{2,14}?)(?:多少钱|保留多久|保存多久|有效期多长)[?？]?$/u)?.[1];
  if(topic&&/^[\p{Script=Han}]{2,14}(?:保留|保存|收费|价格|每张|有效期|售价)/u.test(body)&&!/^(?:此项|该项|这些|它们|一律|统一|可以|须要|需|只需|应当|最多|最低|最长|一般)/u.test(body)){
    for(let i=1;i<topic.length;i++)if(body.includes(topic.slice(i-1,i+1)))return true;
    return false;
  }
  return true;
}
