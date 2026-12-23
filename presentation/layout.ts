// One logical-pixel model for both separators, overlay review and the composer.
export type Preferences = {left:number; right:number; collapsed:boolean; open:boolean};
type Side = 'left' | 'right';

/** Bound only valid intervals; narrow layouts switch modes before clamping. */
function limit(value:number, lo:number, hi:number) {
  return Math.round(Math.max(lo, Math.min(value, hi)));
}

/** Sanitize the versioned preference record independently of the current window. */
export function preferences(value:Record<string,unknown>):Preferences {
  return {
    left:limit(Number(value.left)||232,200,320),
    right:Math.max(320,Number.isFinite(Number(value.right)) && Number(value.right) || 328),
    open:value.open === true, collapsed:value.collapsed === true
  };
}

/** Shrink the effective layout only. Keep the user's original widths for the next resize. */
export function measure(width:number, prefs:Preferences, focus=false) {
  const available = Math.max(0,Math.floor(width));
  const drawer = available < (prefs.open ? 864 : 536);
  const overlay = prefs.open && (focus || drawer);
  const leftMax = Math.min(320, available - 480 - (prefs.open ? 336 : 8));
  const left = drawer ? 0 : prefs.collapsed || leftMax < prefs.left ? 48 : prefs.left;
  const gap = drawer ? 0 : prefs.open && !overlay ? 16 : 8;
  const max = overlay ? available : Math.max(320,available-left-16-480);
  const right = !prefs.open ? 0 : focus ? available : overlay
    ? Math.min(available, Math.max(320,Math.round(available*.9))) : limit(prefs.right,320,max);
  return {left,right,center:available-left-gap-(overlay ? 0 : right),max,leftMax,overlay,drawer};
}

/** A right divider moves opposite to the width of its pane. */
export function adjust(side:Side, current:number, max:number, key:string, shift:boolean) {
  const min = side === 'left' ? 200 : 320;
  if (key === 'Home') return min;
  if (key === 'End') return max;
  const direction = (key === 'ArrowRight') === (side === 'left') ? 1 : -1;
  return limit(current+direction*(shift ? 32 : 8),min,max);
}

/** Move low-priority items into More without dropping an attachment, mode or primary command. */
export function fitActions(items:{id:string;width:number}[], width:number, gap:number) {
  let used = items.reduce((total,item)=>total+item.width+gap,-gap);
  const overflow:string[]=[];
  for (const id of ['undo','undoOptimize','clarify','draft','optimize','context','think','model','queue','steer','deliver']) {
    if (used<=width) break;
    const item = items.find(item=>item.id===id);
    if (!item) continue;
    used-=item.width+gap;
    overflow.push(id);
  }
  return overflow;
}
