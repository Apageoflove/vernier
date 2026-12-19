export type Reading={usageBudget?:{actual:number;active:number;uncertain:number;remaining:number};observedTokens?:number};
export function readings(rows:Reading[]){
  let actual=0,active=0,uncertain=0,remaining=0,accounts=0,observed=0,observations=0;
  for(const row of rows){
    const b=row.usageBudget;
    if(b){
      actual+=b.actual;active+=b.active;uncertain+=b.uncertain;remaining+=b.remaining;accounts++;
    }else if(typeof row.observedTokens==='number'&&Number.isSafeInteger(row.observedTokens)){
      observed+=row.observedTokens;observations++;
    }
  }
  return {actual,active,uncertain,remaining,accounts,observed,observations};
}
