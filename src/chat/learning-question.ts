// 只为人工工程目标准备一次可跳过、能回指项目源码的学习问题。
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { isInsidePath, isPlatformAbsolute, isProtectedPath, isWindows, pathApi, pathKey, samePath } from '../platform.ts';
import { canonicalFile } from '../security/policy.ts';
import { scanSecrets } from '../security/secret-scan.ts';
import { isSystemDrivePath } from '../security/write-roots.ts';
import { realDirectoryUnder } from './safe-paths.ts';

export const LEARNING_SKIP = '跳过，直接执行';

type LearningInput = {
  project: string; text: string; enabled: boolean; manual: boolean; readOnly: boolean;
  child: boolean; isSteer: boolean; alreadyAsked: (key: string) => boolean; deniedRoots: readonly string[];
};
type LearningQuestion = { key: string; question: string; fact: string; path: string };

const sourceExtension = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|cpp|c|h|vue|svelte)$/i;
const entries = ['src/index.ts', 'src/main.ts', 'src/main.tsx', 'src/index.js', 'src/main.js',
  'index.ts', 'main.ts', 'index.js', 'main.js', 'main.py', 'app.py', 'src/main.py', 'main.go', 'src/main.rs'];
const maxBytes = 16 * 1024;
const sensitive = /(?:^|[\\/])(?:\.|node_modules\b|id_(?:rsa|ed25519))|secret|credential|password|passwd|api[_-]?key|private[_-]?key|token|密钥|凭据/i;

/** 同时需要改动意图和工程对象，咨询或仅讨论方案不打断。 */
function engineeringGoal(text: string, files: readonly string[]): boolean {
  if (/解释|讲解|说说|如何|怎么|怎样|什么|能否|是否|原理|思路|[?？]|[吗么呢]$|\b(?:why|how|explain|what|describe|summarize)\b/i.test(text)) return false;
  if (/不(?:需要|要|用|必).{0,6}(?:改|动|实现)|别(?:改|动)|只给|只读|给出.{0,40}方案|错别字|只.{0,50}注释|\b(?:do not|don't|read.only|typos?)\b/i.test(text)) return false;
  const change = /修复|修正|实现|重构|开发|改造|优化|新增|增加|添加|修改|接入|补充|补齐|补上|编写|迁移|解决|\b(?:fix|implement|refactor|build|add|modify|optimize|migrate)\b/i;
  const target = /代码|功能|模块|接口|组件|页面|脚本|服务|逻辑|系统|应用|程序|数据库|工程|项目|测试|缓存|报错|异常|崩溃|漏洞|缺陷|\b(?:bug|api|feature|module|tests?|service|code|component|endpoint|cache|crash)\b/i;
  return change.test(text) && (files.some(name => sourceExtension.test(name)) || target.test(text));
}

/** 先排除系统盘和链接祖先，再以实际项目地址生成稳定身份。 */
async function projectRoot(project: string, denied: readonly string[]): Promise<string | null> {
  if (!isPlatformAbsolute(project) || (isWindows && (isSystemDrivePath(project) || project.slice(2).includes(':')))) return null;
  const root = pathApi.resolve(project);
  const drive = pathApi.parse(root).root;
  if (root === drive || sensitive.test(root) || isProtectedPath(root, denied) || isProtectedPath(root)) return null;
  if (!realDirectoryUnder(drive, root)) return null;
  const real = await fs.realpath(root);
  return samePath(root, real) ? real : null;
}

/** 只提取有限个路径，不把提问内容或源码片段回显到题面中。 */
function mentionedFiles(text: string): string[] {
  const paths: string[] = [];
  // 引号内的空格和中文目录属于路径，不能把尾部误认成另一个项目内文件。
  for (const match of text.matchAll(/(["'\x60])([\p{L}\w./\\: -]+)\1|[\w./\\:-]+/gu)) {
    const name = (match[2] ?? match[0]).replace(/\.$/, '').replace(/:\d+(?::\d+)?$/, '').replace(/\\/g, '/').replace(/^\.\//, '');
    // 不支持的显式文件也占一个候选，不能把拒绝访问误判为未指定文件。
    if (/\.[a-z]/i.test(name)) paths.push(name);
    if (paths.length >= 4) break;
  }
  return paths;
}

/** 只认行首声明，保留原始行号，绝不拼接声明内容或值。 */
function declaration(source: string, path: string): string | null {
  if (source.includes('\0') || scanSecrets(source).length) return null;
  // 屏蔽常见多行注释、字符串和模板，换行单独保留以便核对行号。
  const nonCode = /\/\/[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|\x60(?:\\[\s\S]|[^\\\x60])*(?:\x60|$)|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'/g;
  const lines = source.replace(nonCode, part => part.replace(/[^\r\n]/g, ' ')).split(/\r\n?|\n/);
  const pattern = /^\s*(?:export\s+)?(?:default\s+)?(?:pub\s+)?(?:async\s+)?(?:function|class|const|interface|type|def|func|fn)\s+([a-zA-Z_]\w{0,63})(?=\s*(?:[({<:=]|\b(?:extends|implements)\b))/;
  for (const [index, line] of lines.entries()) {
    const symbol = pattern.exec(line)?.[1];
    if (symbol && !sensitive.test(symbol)) return path + ':' + (index + 1) + ' 声明了 ' + symbol;
  }
  return null;
}

/** 拒绝访问和无有效声明均不产生问题，只有确实缺失时调用方才考虑入口。 */
async function inspect(root: string, name: string, denied: readonly string[]): Promise<{ path: string; fact: string } | null> {
  if (!sourceExtension.test(name) || name.length > 300 || sensitive.test(name) || name.includes('..') || scanSecrets(name).length) return null;
  if (name.startsWith('//') || /:/.test(name.replace(/^[A-Za-z]:\//, '')) || (isWindows && name.startsWith('/'))) return null;
  const file = pathApi.resolve(root, name);
  if (!isInsidePath(root, file) || isProtectedPath(file, denied) || (isWindows && isSystemDrivePath(file))) return null;
  canonicalFile(root, file);
  const before = await fs.lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || !samePath(file, await fs.realpath(file))) return null;
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    // 对打开的句柄重复核对身份，避免检查后路径被替换成另一个文件。
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino) return null;
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    const truncated = opened.size > bytesRead;
    const source = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead), { stream: truncated });
    const path = pathApi.relative(root, file).split(pathApi.sep).join('/');
    // 末行可能正好截在标识符中间，不能拿半个名字出题。
    const fact = declaration(truncated ? source.slice(0, source.lastIndexOf('\n') + 1) : source, path);
    return fact ? { path, fact } : null;
  } finally {
    await handle.close();
  }
}

/** 由调用方记录实际问过的目标，本函数不写状态。 */
export async function prepareLearningQuestion(input: LearningInput): Promise<LearningQuestion | null> {
  if (!input.enabled || !input.manual || input.readOnly || input.child || input.isSteer) return null;
  const goal = input.text.normalize('NFKC').trim().replace(/\s+/g, ' ').replace(/[。.!！]+$/, '');
  const named = mentionedFiles(input.text);
  if (!engineeringGoal(goal, named)) return null;
  const root = await projectRoot(input.project, input.deniedRoots).catch(() => null);
  if (!root) return null;
  const key = createHash('sha256').update(pathKey(root)).update('\0').update(goal).digest('hex');
  if (input.alreadyAsked(key)) return null;
  let missing = true;
  for (const files of [named, entries]) {
    if (!missing) break;
    for (const name of files) {
      const evidence = await inspect(root, name, input.deniedRoots)
        .catch(error => error?.code === 'ENOENT' ? undefined : null);
      if (evidence === undefined) continue;
      missing = false;
      if (!evidence) continue;
      const question = evidence.fact + '。你觉得这次改动要解决什么问题？你最想从中学到什么，为什么？';
      return { key, question, ...evidence };
    }
  }
  return null;
}
