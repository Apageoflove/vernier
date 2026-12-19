// Logical document shared by the live composer and the independently mounted rewind editor.
export type Pair = [number,number];
export type Anchor = {textOffset?:number};
export type Frame = {mime:string;dataBase64:string;atSec:number};
export type Payload = Anchor & {
  kind:'file'|'image'|'video'; path?:string; name?:string; mime?:string; dataBase64?:string;
  width?:number; height?:number; reference?:string; durationSec?:number; sizeBytes?:number;
  original?:{scope:string;dataBase64:string}; videoRef?:string; videoScope?:string; frames?:Frame[];
};
export type Chip = Payload & {
  id:string; status:'processing'|'ready'|'failed'; file?:File; token?:string; url?:string;
  orig?:{width:number;height:number;bytes:number}; recompressed?:boolean; note?:string;
};
type Snapshot = {text:string; selection:Pair; entries:[Chip,number|undefined][]; waiting:[Chip,number|undefined][]};

type Edit={before:Snapshot;after?:Snapshot};

/** Clamp to a UTF-16 boundary, including when an external selection splits an emoji. */
export function offset(text:string, index?:number) {
  const n=Number.isSafeInteger(index)?Math.max(0,Math.min(text.length,index!)):text.length;
  return n && /[\uD800-\uDBFF]/.test(text[n-1]) && /[\uDC00-\uDFFF]/.test(text[n]) ? n-1 : n;
}

/** Stable ties preserve the user's ordering even when no text separates two chips. */
export function sort<T extends Anchor>(text:string,items:T[]) {
  for(const item of items) if(item.textOffset!=null) item.textOffset=offset(text,item.textOffset);
  return items.sort((a,b)=>(a.textOffset??text.length)-(b.textOffset??text.length));
}

/** Return literal text segments for the Svelte each block without introducing token text. */
export function runs<T extends Anchor>(text:string,items:T[]) {
  const parts:(string|T)[]=[];
  let cursor=0;
  for(const item of sort(text,[...items])) {
    const pos=item.textOffset??text.length;
    if(pos>cursor) parts.push(text.slice(cursor,pos));
    parts.push(item);
    cursor=pos;
  }
  if(cursor<text.length) parts.push(text.slice(cursor));
  return parts;
}

/** Locate a native edit using the beforeinput range to disambiguate runs of identical text. */
export function rebase(items:Anchor[],before:string,after:string,range?:Pair) {
  if(before===after)return;
  let prefix=0,suffix=0;
  const limit=Math.min(range?.[0]??before.length,after.length);
  while(prefix<limit && before[prefix]===after[prefix])prefix++;
  const tail=Math.min(before.length-(range?.[1]??prefix),after.length-prefix);
  while(suffix<tail && before.at(-suffix-1)===after.at(-suffix-1))suffix++;
  for(const item of items) {
    const n=item.textOffset;
    if(n!=null && n>prefix) item.textOffset=offset(after,n>=before.length-suffix?n+after.length-before.length:prefix);
  }
}

/** Mutable media objects outlive snapshots so pending decodes can settle during undo. */
export class ComposerDocument {
  text:string;
  items:Chip[];
  waiting:Chip[]=[];
  selection:Pair=[0,0];
  private past:Edit[]=[];
  private future:Edit[]=[];

  /** Start an isolated history for a new draft or a recalled queue entry. */
  constructor(text='',items:Chip[]=[]) {
    this.text=text;
    this.items=sort(text,items);
    this.select(text.length+items.length);
  }
  /** A chip takes up one local unit and zero transmitted characters. */
  positions() {return this.items.map((item,i)=>(item.textOffset??this.text.length)+i);}
  /** Resolve local ranges for native consumers such as @ completion. */
  nativeRange():Pair {
    const positions=this.positions();
    const plain=(pos:number)=>pos-positions.filter(n=>n<pos).length;
    return [plain(this.selection[0]),plain(this.selection[1])];
  }
  /** Select after equal-position chips for a native caret without rich affinity. */
  fromNative(a:number,b=a) {
    const rich=(n:number)=>n+this.items.filter(item=>(item.textOffset??this.text.length)<=n).length;
    this.select(rich(offset(this.text,a)), rich(offset(this.text,b)));
  }
  /** Normalize to an ordered pair before modifying the document. */
  select(a:number,b=a) {
    const max=this.text.length+this.items.length;
    this.selection=[Math.max(0,Math.min(a,b,max)),Math.max(0,Math.min(max,Math.max(a,b)))];
  }
  /** Only positions are copied. Binary data and decoder ownership remain stable. */
  snapshot():Snapshot {
    const capture=(chip:Chip):[Chip,number|undefined]=>[chip,chip.textOffset];
    return {text:this.text,selection:[...this.selection],entries:this.items.map(capture),waiting:this.waiting.map(capture)};
  }
  /** Commit a whole gesture, including any files transferred alongside text. */
  checkpoint() {
    this.commit();
    this.past.push({before:this.snapshot()});
    if(this.past.length>50)this.past.shift();
    this.future=[];
  }
  /** Persist the edit's final caret before a subsequent pointer move can change it. */
  commit(){
    const edit=this.past.at(-1);
    if(edit&&!edit.after)edit.after=this.snapshot();
  }
  /** Restore both sides of a chip after undo, redo or a prompt rewrite. */
  restore(snapshot:Snapshot) {
    const recover=([chip,n]:[Chip,number|undefined])=>{chip.textOffset=n;return chip;};
    this.items=snapshot.entries.map(recover).filter(item=>item.status!=='failed');
    this.waiting=snapshot.waiting.map(recover);
    this.text=snapshot.text;
    this.select(...snapshot.selection);
  }
  /** Undo and redo never cross conversation boundaries. */
  history(direction:-1|1) {
    this.commit();
    const edit=(direction===1?this.future:this.past).pop();
    if(!edit)return false;
    (direction===1?this.past:this.future).push(edit);
    this.restore(direction===1?edit.after!:edit.before);
    return true;
  }
  /** Import native text without discarding chips on a complete rewrite. */
  setText(value:string,range?:Pair,native=false) {
    if(value!==this.text) {
      // Chromium owns plain typing until an atomic gesture introduces its own history.
      if(!native||this.items.length||this.waiting.length||this.past.length||this.future.length)this.checkpoint();
      rebase([...this.items,...this.waiting],this.text,value,range);
      this.text=value;
      sort(value,this.items);
    }
    this.select(value.length+this.items.length);
  }
  /** Replace whole selected chips and text, never their rendered labels. */
  replace(insert:string,added:Chip[]=[],pending:Chip[]=[]) {
    this.checkpoint();
    const [a,b]=this.selection,[start,end]=this.nativeRange(),positions=this.positions();
    const count=a-start;
    const next=this.text.slice(0,start)+insert+this.text.slice(end);
    this.items=this.items.filter((item,i)=>{
      if(positions[i]>=b && item.textOffset!=null) item.textOffset+=insert.length-(end-start);
      return positions[i]<a || positions[i]>=b;
    });
    rebase(this.waiting,this.text,next,[start,end]);
    for(const item of [...added,...pending])item.textOffset=start+insert.length;
    this.waiting.push(...pending);
    this.items.splice(count,0,...added);
    this.text=next;
    sort(next,this.items);
    this.select(a+insert.length+added.length);
    this.commit();
  }
}
