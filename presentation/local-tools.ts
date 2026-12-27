/** Pure, host-independent logic for VERNIER's native productivity tools. */
export type WeekTask={id:string;day:string;title:string;important:number;done:number;revision:number};
export type WeekRequest={op:'add'|'edit'|'check'|'remove'|'list';start:string;day?:string;title?:string;important?:boolean;task?:string;revision?:number};
export const utilityList=[
  {id:'weekly',name:'周计划',en:'Weekly planner',icon:'calendar',zh:'排优先级，跟踪每周进度',help:'Prioritize tasks and track the week',keywords:'待办 任务 日历 工作安排 todo calendar'},
  {id:'focus',name:'番茄钟',en:'Focus timer',icon:'clock',zh:'专注倒计时，提醒起身',help:'Focus, then take a movement break',keywords:'计时 专注 久坐提醒 pomodoro timer break'},
  {id:'disk',name:'磁盘占用',en:'Folder sizes',icon:'folder',zh:'找出占用空间的大文件',help:'Find the largest files and folders',keywords:'磁盘分析 空间 文件夹 disk insight storage'}
] as const;
export type Utility=typeof utilityList[number]['id'];
export function calendar(offset=0,now=new Date()){
  const monday=new Date(Date.UTC(now.getFullYear(),now.getMonth(),now.getDate()-((now.getDay()+6)%7)+7*offset));
  return Array.from({length:7},(_,n)=>new Date(+monday+n*86400000).toISOString().slice(0,10));
}
export function secondsLeft(deadline:number,now=Date.now()){
  return Math.max(0,Math.ceil((deadline-now)/1000));
}
export type FileStat=Pick<File,'webkitRelativePath'|'name'|'size'>;
export function folderSizes(files:ArrayLike<FileStat>){
  if(files.length>100000)throw Error('limit');
  let bytes=0;
  const groups=new Map<string,number>(), largest:{path:string;size:number}[]=[];
  for(let i=0;i<files.length;i++){
    const file=files[i],size=file.size;
    const path=file.webkitRelativePath||file.name;
    const parts=path.split('/');
    const key=parts.length>2?parts[1]+'/':'';
    bytes+=size;
    groups.set(key,(groups.get(key)??0)+size);
    // Retain only 10 labels, never File handles, byte contents or absolute paths.
    if(largest.length<10||size>largest[9].size){
      largest.push({path,size});largest.sort((a,b)=>b.size-a.size);
      if(largest.length>10)largest.pop();
    }
  }
  return {bytes,count:files.length,largest,groups:[...groups].sort((a,b)=>b[1]-a[1]).slice(0,10)};
}
export function byteLabel(n:number){
  const level=Math.min(4,Math.max(0,Math.floor(Math.log2(n||1)/10)));
  return (n/1024**level).toFixed(level?1:0)+' '+['B','KiB','MiB','GiB','TiB'][level];
}
