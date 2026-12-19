<!-- Search relies on the exact original patch child indices. Only move grid slots. -->
<script lang="ts">
  let {target,identity,seen}:{target:HTMLElement; identity:string; seen:Set<string>}=$props();
  let split=$state(false);
  let reviewed=$derived(seen.has(identity));
  /** Pair a contiguous removal/addition run. Hunk headers and context span the row. */
  function changeView(){
    const patch=target.querySelector<HTMLElement>('.patch');
    if(!patch) return;
    split=!split;
    patch.classList.toggle('side-by-side',split);
    let left=1,right=1, adding=false;
    for (const node of patch.querySelectorAll<HTMLElement>(':scope > .pl')) {
      const del=node.classList.contains('del'),add=node.classList.contains('add');
      if (!del&&!add) {
        node.style.gridRow=String(Math.max(left,right));
        node.style.gridColumn='1 / -1';
        left=right=Math.max(left,right)+1;
      } else {
        if (del&&adding) left=right=Math.max(left,right);
        node.style.gridRow=String(del?left++:right++);
        node.style.gridColumn=del?'1':'2';
      }
      adding=add;
    }
  }
  /** Keep the review marker local to this conversation and exact turn/block. */
  function mark(){
    reviewed=!reviewed;
    if(reviewed) seen.add(identity);
    else seen.delete(identity);
    target.closest('details')?.classList.toggle('reviewed',reviewed);
  }
</script>
<div class="file-tools">
  <button type="button" class="btn sm" data-split aria-pressed={split} onclick={changeView}>{split?'统一视图':'双栏对比'}</button>
  <button type="button" class="btn sm" aria-pressed={reviewed} onclick={mark}>{reviewed?'已审阅':'标为已读'}</button>
</div>
