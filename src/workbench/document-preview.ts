/** Run the bundled, read-only document preview helper in an isolated process under the data root. */
import {execFile} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {dataRoot,findPython} from '../platform.ts';
import {minimalChildEnv} from '../chat/child-env.ts';
const run=promisify(execFile);
const helper=fileURLToPath(new URL('./preview-document.py',import.meta.url));
export async function documentPreview(file:string,page=0):Promise<{text?:string;truncated?:boolean;pages?:number;png?:string}> {
  const python=findPython();
  if(!python)throw new Error('未找到 Python，无法预览文档，可使用本地应用。');
  const base=join(dataRoot(),'harness');
  const temp=join(base,'temp'), home=join(base,'home');
  try {
    for(const dir of [temp,join(home,'roaming'),join(home,'local')])mkdirSync(dir,{recursive:true});
    const {stdout}=await run(python,['-I','-B','-X','utf8',helper,file,String(page)],{
      encoding:'utf8',cwd:temp,windowsHide:true,timeout:7000,maxBuffer:12*1024*1024,
      env: minimalChildEnv({SystemRoot:process.env.SystemRoot,USERPROFILE:home,HOME:home,APPDATA:join(home,'roaming'),LOCALAPPDATA:join(home,'local')}),
    });
    return JSON.parse(stdout);
  } catch {throw new Error('文档受保护、损坏或超过预览上限，可使用本地应用。');}
}
