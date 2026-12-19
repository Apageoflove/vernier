function uuid(value) {
  if (typeof value !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value)) throw Error('缺少有效的 MausBot UUID');
  return value.toLowerCase();
}
function text(value, limit, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw Error(`${label} 无效或超长`);
  return value.trim();
}
function keys(row, allowed) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('配置必须是对象');
  const extra = Object.keys(row).filter(k => !allowed.includes(k));
  if (extra.length) throw Error(`不支持字段 ${extra.join('、')}`);
}
function timestamp(value) {
  if (!Number.isSafeInteger(value) || !Number.isFinite(new Date(value).getTime())) throw Error('调度时间必须是毫秒时间戳');
}
export function mausRole(row) {
  keys(row, ['id','name','soul']);
  if (row.soul !== undefined && (typeof row.soul !== 'string' || row.soul.length > 4000)) throw Error('人格字段无效');
  return {id:uuid(row.id), name:text(row.name,40,'名称'), soul:row.soul ?? ''};
}
export function mausRoutine(row, roleId) {
  keys(row, ['id','botId','target','runOn','name','prompt','schedule','durationMinutes','timeoutMinutes','enabled','attachments','overlap','createdAt','updatedAt','nextRunAt']);
  if (uuid(row.botId) !== roleId) throw Error('任务与角色身份不符');
  if (row.target !== 'bot' || row.runOn !== 'maus') throw Error('仅支持 target=bot 和 runOn=maus 的本机任务');
  if (row.attachments !== undefined && (!Array.isArray(row.attachments) || row.attachments.length)) throw Error('不支持附件');
  if (row.overlap !== undefined && !['skip','queue'].includes(row.overlap)) throw Error('未知重叠策略');
  const schedule = row.schedule;
  if (schedule?.type === 'once') {
    keys(schedule, ['type','at']);
    timestamp(schedule.at);
  } else if (schedule?.type === 'interval') {
    keys(schedule, ['type','anchorAt','everyMinutes']);
    timestamp(schedule.anchorAt);
    if (!Number.isInteger(schedule.everyMinutes) || schedule.everyMinutes < 5 || schedule.everyMinutes > 1440) throw Error('间隔须为 5–1440 分钟');
  } else throw Error('仅支持 once 或带 anchorAt 的无限制 interval');
  if (!Number.isInteger(row.durationMinutes) || row.durationMinutes < 5 || row.durationMinutes > 240) throw Error('预计时长须为 5–240 分钟');
  const timeout = row.timeoutMinutes === undefined ? 180 : row.timeoutMinutes;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 1440) throw Error('执行超时须为 1–1440 分钟');
  return {id:uuid(row.id), botId:roleId, runOn:'maus', target:'bot', name:text(row.name,80,'任务名称'), prompt:text(row.prompt,20000,'任务提示'),
    schedule:schedule.type === 'once' ? {type:'once', at:schedule.at} : {type:'interval', anchorAt:schedule.anchorAt, everyMinutes:schedule.everyMinutes}, durationMinutes:row.durationMinutes, timeoutMinutes:timeout, overlap:row.overlap ?? 'skip'};
}