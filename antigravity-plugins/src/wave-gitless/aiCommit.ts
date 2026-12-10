import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cleanChildEnv, findExecutableCrossPlatform, spawnCrossPlatform } from '../shared/workspace';
import { runGit as runGitCore } from './gitHelpers';

export interface GenerateCommitMessageOptions {
  scope?: 'auto' | 'staged' | 'all';
  defaultBypassProxy?: boolean;
}

export interface GenerateCommitMessageResult {
  message: string;
  basis: 'staged' | 'all';
  fileCount: number;
  recentSampleCount: number;
  durationMs: number;
}

const NOISY_DIFF_EXCLUDES = [
  ':(exclude)pnpm-lock.yaml',
  ':(exclude)package-lock.json',
  ':(exclude)yarn.lock',
  ':(exclude)bun.lockb',
  ':(exclude)*.min.js',
  ':(exclude)*.min.css',
  ':(exclude)*.map',
  ':(exclude)*.vsix',
  ':(exclude)*.svg',
  ':(exclude)dist/*',
  ':(exclude)build/*',
];

const BINARY_OR_NOISY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.vsix',
  '.wgt',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp3',
  '.mp4',
  '.mov',
  '.lock',
  '.svg',
]);

export interface PreparedCommitPrompt {
  prompt: string;
  basis: 'staged' | 'all';
  fileCount: number;
  recentSampleCount: number;
}

function findAgyBinary(): string | undefined {
  const candidates: string[] = [];
  if (process.env.AGY_BIN && process.env.AGY_BIN.trim()) {
    candidates.push(process.env.AGY_BIN.trim());
  }
  const home = os.homedir();
  if (process.platform === 'win32') {
    candidates.push(
      path.join(home, '.local', 'bin', 'agy.exe'),
      path.join(home, '.local', 'bin', 'agy.cmd'),
      path.join(home, '.gemini', 'antigravity', 'bin', 'agy.exe'),
      path.join(home, '.gemini', 'antigravity', 'bin', 'agy.cmd'),
    );
    if (process.env.LOCALAPPDATA) {
      candidates.push(
        path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'bin', 'agy.exe'),
        path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'bin', 'agy.cmd'),
      );
    }
  } else {
    candidates.push(
      path.join(home, '.local', 'bin', 'agy'),
      path.join(home, '.gemini', 'antigravity', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    );
  }
  return findExecutableCrossPlatform(['agy'], candidates);
}

async function runOpenAiCompatiblePrompt(prompt: string, timeoutMs = 45_000): Promise<string> {
  const apiKey = process.env.WAVE_AI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('未配置 WAVE_AI_API_KEY');
  }
  const baseUrl = (process.env.WAVE_AI_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = process.env.WAVE_AI_MODEL?.trim() || 'gpt-4o-mini';
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        {
          role: 'user',
          content: prompt,
        },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`OpenAI 兼容接口请求失败 (HTTP ${resp.status}): ${errText.slice(0, 200)}`);
  }

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data?.choices?.[0]?.message?.content;
  if (!content || !content.trim()) {
    throw new Error('OpenAI 兼容接口未返回有效内容');
  }
  return content;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

interface ParsedStatusEntry {
  path: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

function parsePorcelainStatus(raw: string): ParsedStatusEntry[] {
  const entries: ParsedStatusEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    let relPath = line.slice(3);
    if (relPath.includes(' -> ')) {
      relPath = relPath.split(' -> ').pop() || relPath;
    }
    relPath = unquoteGitPath(relPath);
    if (!relPath) continue;
    const untracked = x === '?' && y === '?';
    const staged = !untracked && x !== ' ' && x !== '?';
    const unstaged = !untracked && y !== ' ' && y !== '?';
    entries.push({ path: relPath, indexStatus: x, worktreeStatus: y, staged, unstaged, untracked });
  }
  return entries;
}

function readUntrackedFilePreview(repoRoot: string, relPath: string, maxChars = 1400): string | null {
  const ext = path.extname(relPath).toLowerCase();
  if (BINARY_OR_NOISY_EXTS.has(ext)) return null;
  const fullPath = path.resolve(repoRoot, relPath);
  if (!fullPath.startsWith(path.resolve(repoRoot) + path.sep)) return null;
  try {
    const st = fs.statSync(fullPath);
    if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) return null;
    const buf = fs.readFileSync(fullPath);
    // Skip binary files containing null bytes
    const probeLen = Math.min(buf.length, 1024);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return null;
    }
    const text = buf.toString('utf8');
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}\n... (已截断)`;
  } catch {
    return null;
  }
}

function clipText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n\n... [内容过长，已截断至前 ${maxChars} 字符]`;
}

function cleanGeneratedCommitMessage(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n').trim();
  // Strip outer markdown code fence if model wrapped output in ```...```
  const fenceMatch = text.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  // Remove common leading boilerplate prefixes
  text = text
    .replace(/^(?:建议的?提交说明|提交说明|Commit\s*Message)\s*[:：]\s*/i, '')
    .trim();
  // Strip wrapping quotes if single line wrapped in quotes
  if (
    !text.includes('\n') &&
    ((text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith('`') && text.endsWith('`')) ||
      (text.startsWith('「') && text.endsWith('」')))
  ) {
    text = text.slice(1, -1).trim();
  }
  // Collapse excessive blank lines
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return text;
}

function parseAgyJsonOutput(stdout: string): { response?: string; status?: string; error?: string } | null {
  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line) as { response?: string; status?: string; error?: string };
      if (typeof parsed === 'object' && parsed !== null && ('response' in parsed || 'status' in parsed)) {
        return parsed;
      }
    } catch {
      // keep scanning
    }
  }
  return null;
}

function runAgyPrompt(agyBin: string, prompt: string, timeoutMs = 55_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const home = os.homedir();
    const extraPaths =
      process.platform === 'win32'
        ? [path.join(home, '.local', 'bin')]
        : [path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
    const curPath = process.env.PATH || (process.platform === 'win32' ? '' : '/usr/bin:/bin');
    const mergedPath = [...extraPaths.filter((p) => !curPath.includes(p)), curPath].filter(Boolean).join(path.delimiter);

    const env: NodeJS.ProcessEnv = cleanChildEnv({
      ...process.env,
      PATH: mergedPath,
      LANG: process.env.LANG || 'zh_CN.UTF-8',
    });
    delete env.ANTIGRAVITY_CONVERSATION_ID;
    delete env.ANTIGRAVITY_TRAJECTORY_ID;
    delete env.ANTIGRAVITY_SOURCE_METADATA;

    const args = [
      '--disable-slash-commands',
      '--effort',
      'low',
      '--output-format',
      'json',
      '--print-timeout',
      '45s',
      '-p',
      prompt,
    ];

    const child = spawnCrossPlatform(agyBin, args, {
      cwd: os.tmpdir(),
      env,
      useProcessGroup: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = () => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        killTimer = null;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 2000);
      killTimer.unref?.();
      reject(new Error('AI 生成提交说明超时，请稍后重试'));
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('exit', () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    });
    child.on('error', (err) => {
      clearTimers();
      if (settled) return;
      settled = true;
      reject(new Error(`启动 agy CLI 失败：${err.message}`));
    });
    child.on('close', (code) => {
      clearTimers();
      if (settled) return;
      settled = true;
      const parsed = parseAgyJsonOutput(stdout);
      if (parsed) {
        if (parsed.status === 'SUCCESS' && parsed.response && parsed.response.trim()) {
          resolve(parsed.response);
          return;
        }
        const errMsg = parsed.error || stderr.trim() || `agy 返回状态 ${parsed.status || code}`;
        reject(new Error(`AI 生成失败：${errMsg}`));
        return;
      }
      if (code === 0 && stdout.trim()) {
        resolve(stdout);
        return;
      }
      reject(new Error(`AI 生成失败（退出码 ${code ?? -1}）：${(stderr || stdout).trim().slice(0, 240)}`));
    });
  });
}

export async function prepareCommitPrompt(
  repoRoot: string,
  opts: GenerateCommitMessageOptions = {},
): Promise<PreparedCommitPrompt> {
  const runGit = (args: string[]) =>
    runGitCore(repoRoot, args, {
      defaultBypassProxy: opts.defaultBypassProxy ?? true,
    });

  const statusRaw = await runGit(['status', '--porcelain=v1', '-uall']);
  const entries = parsePorcelainStatus(statusRaw);
  if (entries.length === 0) {
    throw new Error('当前工作区没有未提交的改动，无法生成提交说明');
  }

  const stagedEntries = entries.filter((e) => e.staged);
  const scope = opts.scope || 'auto';
  const useStagedOnly = scope === 'staged' || (scope === 'auto' && stagedEntries.length > 0);
  if (scope === 'staged' && stagedEntries.length === 0) {
    throw new Error('当前暂存区为空，没有已暂存的改动');
  }

  const targetEntries = useStagedOnly ? stagedEntries : entries;
  const basis: 'staged' | 'all' = useStagedOnly ? 'staged' : 'all';

  let hasHead = true;
  try {
    await runGit(['rev-parse', '--verify', '--quiet', 'HEAD']);
  } catch {
    hasHead = false;
  }

  // 1. Recent commit subjects for style matching
  let recentCommits: string[] = [];
  if (hasHead) {
    try {
      const logRaw = await runGit(['log', '-n', '12', '--no-merges', '--pretty=format:%s']);
      recentCommits = logRaw
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 10);
      if (recentCommits.length === 0) {
        const fallbackLog = await runGit(['log', '-n', '8', '--pretty=format:%s']);
        recentCommits = fallbackLog
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 8);
      }
    } catch {
      recentCommits = [];
    }
  }

  // 2. Branch name (sometimes provides module/context hint)
  let branchName = '';
  try {
    branchName = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  } catch {
    branchName = '';
  }

  // 3. Diff stat + filtered diff body
  let diffStat = '';
  let diffBody = '';
  if (useStagedOnly) {
    diffStat = await runGit(['diff', '--cached', '--stat=120,80']).catch(() => '');
    diffBody = await runGit(['diff', '--cached', '--unified=2', '--', '.', ...NOISY_DIFF_EXCLUDES]).catch(() => '');
    if (!diffBody.trim()) {
      diffBody = await runGit(['diff', '--cached', '--unified=2']).catch(() => '');
    }
  } else if (hasHead) {
    diffStat = await runGit(['diff', 'HEAD', '--stat=120,80']).catch(() => '');
    diffBody = await runGit(['diff', 'HEAD', '--unified=2', '--', '.', ...NOISY_DIFF_EXCLUDES]).catch(() => '');
    if (!diffBody.trim()) {
      diffBody = await runGit(['diff', 'HEAD', '--unified=2']).catch(() => '');
    }
  } else {
    diffStat = await runGit(['diff', '--cached', '--stat=120,80']).catch(() => '');
    diffBody = await runGit(['diff', '--cached', '--unified=2']).catch(() => '');
  }

  // 4. Untracked files preview when generating for all changes
  const untrackedPreviews: string[] = [];
  if (!useStagedOnly) {
    const untrackedFiles = entries.filter((e) => e.untracked).slice(0, 6);
    for (const f of untrackedFiles) {
      const preview = readUntrackedFilePreview(repoRoot, f.path, 1200);
      if (preview) {
        untrackedPreviews.push(`### 新增文件：${f.path}\n${preview}`);
      }
    }
  }

  const fileListText = targetEntries
    .slice(0, 60)
    .map((e) => {
      const code = e.untracked ? '??' : `${e.indexStatus}${e.worktreeStatus}`.trim() || 'M';
      return `- [${code}] ${e.path}`;
    })
    .join('\n');

  const recentStyleBlock =
    recentCommits.length > 0
      ? recentCommits.map((msg, idx) => `${idx + 1}. ${msg}`).join('\n')
      : '（当前仓库暂无历史提交记录，默认输出简洁规范的中文提交说明，如 feat: ... / fix: ...）';

  const sections: string[] = [
    '你是一名资深的 Git 提交说明撰写专家。请仅根据我下面提供的仓库改动信息，直接生成一条精准、凝练的 Git 提交说明。',
    '',
    '【硬性要求】',
    '1. 严禁调用任何工具、严禁读写文件或执行命令，直接输出最终文本。',
    '2. 自动跟随本仓库「最近提交历史」的语言、格式、前缀习惯与简洁度：',
    '   - 若历史提交大多使用 Conventional Commits（如 `feat:`、`fix(xxx):`、`refactor:`），请严格沿用同样格式；',
    '   - 若历史提交大多为纯中文直接描述（无英文前缀），请直接输出纯中文；',
    '   - 若历史提交大多使用英文，则跟随使用英文；',
    '   - 切勿编造历史提交中出现过的具体工单号/需求编号（如 JIRA-123 / #456）。',
    '3. 只输出提交说明本身：不要 Markdown 代码块、不要引号、不要「提交说明：」前缀、不要任何解释或客套话。',
    '4. 优先输出单行精准标题（12~55 字，直击业务/功能改动本质，避免罗列文件名）；仅当本次改动明显包含多个独立子项时，可输出「1 行总标题 + 空行 + 2~4 条 `- ` 精炼要点」。',
    '',
    `【当前分支】${branchName || '未知'}`,
    `【改动范围】${useStagedOnly ? '仅已暂存改动 (staged)' : '工作区全部未提交改动'}，共 ${targetEntries.length} 个文件`,
    '',
    '【最近提交历史（请模仿其风格）】',
    recentStyleBlock,
    '',
    '【变更文件列表】',
    fileListText,
  ];

  if (diffStat.trim()) {
    sections.push('', '【变更统计 (git diff --stat)】', clipText(diffStat, 2500));
  }
  if (diffBody.trim()) {
    sections.push('', '【核心代码差异 (git diff)】', clipText(diffBody, 16_000));
  }
  if (untrackedPreviews.length > 0) {
    sections.push('', '【新增未跟踪文件内容预览】', clipText(untrackedPreviews.join('\n\n'), 5000));
  }

  const prompt = sections.join('\n');
  return {
    prompt,
    basis,
    fileCount: targetEntries.length,
    recentSampleCount: recentCommits.length,
  };
}

export async function generateCommitMessage(
  repoRoot: string,
  opts: GenerateCommitMessageOptions = {},
): Promise<GenerateCommitMessageResult> {
  const startedAt = Date.now();
  const hasOpenAiKey = Boolean(process.env.WAVE_AI_API_KEY?.trim());
  const agyBin = hasOpenAiKey ? undefined : findAgyBinary();

  if (!hasOpenAiKey && !agyBin) {
    throw new Error(
      '未检测到可用的 AI 生成通道：请在 VS Code 设置中配置 waveIde.aiApiKey（OpenAI 兼容接口）、启用 Copilot 模型，或安装 agy CLI。',
    );
  }

  const prepared = await prepareCommitPrompt(repoRoot, opts);
  const rawResponse = hasOpenAiKey
    ? await runOpenAiCompatiblePrompt(prepared.prompt)
    : await runAgyPrompt(agyBin!, prepared.prompt);
  const message = cleanGeneratedCommitMessage(rawResponse);
  if (!message) {
    throw new Error('AI 未返回有效的提交说明，请重试');
  }

  return {
    message,
    basis: prepared.basis,
    fileCount: prepared.fileCount,
    recentSampleCount: prepared.recentSampleCount,
    durationMs: Date.now() - startedAt,
  };
}
