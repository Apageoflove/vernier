export type Charge={amount:number;currency:string;estimated?:boolean};
export type MoneyPrefs={unit:'CNY'|'USD';rate:number};
const key='vernier.money.v1';
export function moneyPrefs():MoneyPrefs{
  try{
    const p=JSON.parse(localStorage.getItem(key)||'{}');
    if(['CNY','USD'].includes(p.unit)&&Number.isFinite(p.rate)&&p.rate>0&&p.rate<=10000)return p;
  }catch{/* Storage may be unavailable on a read-only host. */}
  return {unit:'CNY',rate:7};
}
export function setMoney(p:MoneyPrefs){
  if(!['CNY','USD'].includes(p.unit)||!Number.isFinite(p.rate)||p.rate<=0||p.rate>10000)throw Error('请输入有效汇率');
  localStorage.setItem(key,JSON.stringify(p));
  window.dispatchEvent(new Event('vernier:money'));
}
/** Convert the display only. Never add unrelated currencies or change exported source amounts. */
export function formatCharges(costs:Charge[],prefs=moneyPrefs()){
  const groups=new Map<string,Charge>();
  for(const c of costs){
    if(!Number.isFinite(c.amount)||!c.currency)continue;
    const currency=['CNY','USD'].includes(c.currency)?prefs.unit:c.currency;
    const convert=currency!==c.currency;
    const factor=convert?(currency==='USD'?1/prefs.rate:prefs.rate):1;
    const prev=groups.get(currency);
    groups.set(currency,{currency,amount:(prev?.amount??0)+c.amount*factor,estimated:!!(prev?.estimated||c.estimated||convert)});
  }
  return [...groups.values()].map(c=>{
    const v=Math.abs(c.amount);
    const n=v&&v<.0001?Number(c.amount.toPrecision(3)).toString():c.amount.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:4});
    return (c.estimated?'≈':'')+(c.currency==='CNY'?'￥':c.currency==='USD'?'$':c.currency+' ')+n;
  }).join(' + ');
}
