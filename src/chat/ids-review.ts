/** Offline stdin/stdout adapter for hosts such as IDS. No files, network or subprocesses. */
import {reviewEvidence} from './citation-evidence.ts';
try {
  const parts:Buffer[]=[];
  let length=0;
  for await(const part of process.stdin){
    if((length+=part.length)>5_000_000)throw Error();
    parts.push(part);
  }
  const {version,sources,citations}=JSON.parse(Buffer.concat(parts).toString('utf8'));
  if(version!==1)throw Error();
  console.log(JSON.stringify(reviewEvidence(sources,citations)));
}catch{
  console.error('Invalid version 1 evidence request');
  process.exitCode=2;
}
