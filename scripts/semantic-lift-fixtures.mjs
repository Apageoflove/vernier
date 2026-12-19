/** Frozen synthetic probes. Tickets and three bilingual pairs reuse the repository's offline retrieval tests. */
export const notes = [
  ['TKT104', 'TKT104 Nimbus restore database', 'recover datastore', '还原数据库', 'penguin'],
  ['TKT280', 'TKT280 Quartz replace battery', 'swap cell', '更换电池', 'dolphin'],
  ['TKT917', 'TKT917 Topaz rotate credential', 'renew password', '更新密码', 'ostrich'],
];

export const documents = [
  ['db.md', '忘记密码后，在登录页选择找回密码，通过注册邮箱的验证码重置。'],
  ['refund.md', '商品退货退款必须在签收后七天内申请，原路返款。'],
  ['vehicle.md', '电动汽车充电桩位于地下停车场二层东侧。'],
  ['decoy.md', 'The password field is rendered in blue. The refund chart uses orange labels.'],
  ['entry.md', '# Satellite launch\nOrbital authorization starts with [instructions](handoff.md#Handoff).'],
  ['handoff.md', '# Handoff\n[Instructions](safety.md#Procedure)'],
  ['safety.md', '# Procedure\nCountdown approval requires two signatures.'],
  ['wrong.md', '# Inventory\nCountdown approval is unrelated to invoice processing.'],
  ['source.md', 'See src/worker/run.ts and resolveTask() for ERR_AUTH_410.'],
  ['prefix.md', 'See src/worker/run.ts.bak and resolveTaskLegacy for ERR_AUTH_4100.'],
  ['long.md', '# Training\n' + 'The library holds many books. '.repeat(17) + 'Submarine navigation uses sonar ranging.'],
];

/** Each expected value is a filename, or null when no source answers the query. */
export const questions = [
  ['cross', 'How do I regain access after forgetting my password?', 'db.md'],
  ['cross', 'What is the refund deadline for returned purchases?', 'refund.md'],
  ['cross', 'Where can I park an electric car to recharge its battery?', 'vehicle.md'],
  ['literal', 'src\\worker\\run.ts', 'source.md'],
  ['literal', '查找 resolveTask() 的实现位置', 'source.md'],
  ['literal', 'ERR_AUTH_410', 'source.md'],
  ['reject', 'ERR_AUTH_411', null],
  ['reject', 'Which city hosted the Olympic torch ceremony?', null],
  ['reject', '什么时候修剪玫瑰花枝？', null],
  ['hop', 'Satellite launch countdown approval', 'safety.md'],
  ['late', 'How do submarines navigate underwater?', 'long.md'],
];
