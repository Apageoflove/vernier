/** Map one operator-selected local project to the same SSH workdir for both files and jobs. */
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import type { ExecutionBackend } from './backend.ts';
import { createSystemSshTransport, type SystemSshOptions, type SystemSshTransport } from './ssh-transport.ts';
import { createSshSandboxBackend, resolveInsideRemoteWorkdir } from './ssh-sandbox.ts';

/** Only process settings can select a mapping. Neither the model nor a project file can enable it. */
export function sshProjectBinding(env: NodeJS.ProcessEnv = process.env,
  connect: (options:SystemSshOptions)=>SystemSshTransport = createSystemSshTransport): (project?: string)=>ExecutionBackend|undefined {
  const project = env.HARNESS_SSH_PROJECT?.trim();
  if (!project) return () => undefined;
  const host = env.HARNESS_SSH_ALIAS?.trim(), remoteWorkdir = env.HARNESS_SSH_WORKDIR?.trim() ?? '';
  const knownHostsFile = env.HARNESS_SSH_KNOWN_HOSTS?.trim(), configFile = env.HARNESS_SSH_CONFIG?.trim();
  if (!host || !knownHostsFile || !remoteWorkdir || !configFile || !isAbsolute(project) || remoteWorkdir==='/' ||
      resolveInsideRemoteWorkdir(remoteWorkdir,'.') !== remoteWorkdir) throw Error('SSH 项目需要明确的工作目录、别名、配置和信任文件');
  const local = realpathSync.native(project);
  if (relative(local,project)!=='') throw Error('SSH 项目映射不得经由链接');
  const transport = connect({host, remoteWorkdir, knownHostsFile, configFile});
  const digest = createHash('sha256').update(JSON.stringify([local,host,remoteWorkdir,knownHostsFile,configFile])).digest('hex').slice(0,20);
  const sandbox = createSshSandboxBackend({id:transport.id+':'+digest, transport, remoteWorkdir});
  /** Never transmit an absolute host path or a name that means something else under POSIX. */
  function remote(name:string, directory=false) {
    const path = relative(local,resolve(local,name));
    if (isAbsolute(path) || (!directory && !path) || /[\0:\r\n]/.test(path) ||
      path.split(sep).some(s=>/^(?:\.\.|\.git|\.ssh|\.env(?:\..*)?|\.aws|\.gnupg|\.npmrc)$/i.test(s))) throw Error('SSH 工作域之外的路径');
    return resolveInsideRemoteWorkdir(remoteWorkdir,path.split(sep).join('/') || '.');
  }
  const backend:ExecutionBackend = {
    ...sandbox,
    files: {
      async readFile(path){ return transport.readFile(remote(path)); },
      ...(transport.version ? {version:async(path:string)=>transport.version!(remote(path))} : {}),
      async writeFile(path,data,expectedVersion){ await transport.writeFile(remote(path),data,expectedVersion); },
    },
    async exec(command,cwd,opts) {
      if (opts.shell==='powershell') throw Error('SSH 隔离目录只支持 Bash');
      return sandbox.exec(command,remote(cwd,true),{...opts,timeout:opts.timeout || 30});
    },
  };
  return path => path && isAbsolute(path) && relative(local,path)==='' ? backend : undefined;
}
