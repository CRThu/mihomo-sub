import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// 禁止前导零（如 01.2.3），同时允许 0（如 0.1.2）
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const USAGE = 'bun run bump <patch|minor|major|X.Y.Z> [--no-git] [--help]';

export interface ParsedBumpArgs {
  help: boolean;
  noGit: boolean;
  target?: string;
}

export function parseBumpArgs(args: string[]): ParsedBumpArgs {
  let help = false;
  let noGit = false;
  let target: string | undefined;

  for (const arg of args) {
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--no-git') {
      noGit = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数「${arg}」，用法：${USAGE}`);
    } else if (target !== undefined) {
      throw new Error(`多余的参数「${arg}」，用法：${USAGE}`);
    } else {
      target = arg;
    }
  }

  if (!help && !target) {
    throw new Error(`用法：${USAGE}`);
  }

  return { help, noGit, target };
}

export function buildBumpCommitArgs(currentVersion: string, nextVersion: string): string[] {
  const tagName = `v${nextVersion}`;
  // 通过 pathspec 限定仅提交 package.json，避免将暂存区中的其他无关改动一并卷入发布提交
  return [
    'commit',
    '-m',
    `chore(release): 发布 ${tagName}`,
    '-m',
    `- 将版本号由 ${currentVersion} 更新为 ${nextVersion}`,
    '--',
    'package.json',
  ];
}

export function computeNextVersion(current: string, target: string): string {
  const match = SEMVER_PATTERN.exec(current.trim());
  if (!match) {
    throw new Error(`当前版本号格式非法（需为 X.Y.Z，且无前导零）：${current}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (target === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (target === 'minor') return `${major}.${minor + 1}.0`;
  if (target === 'major') return `${major + 1}.0.0`;
  if (SEMVER_PATTERN.test(target)) return target;

  throw new Error(`不支持的版本参数「${target}」，请传入 patch | minor | major 或 X.Y.Z（无前导零）`);
}

function runGit(args: string[]): void {
  const result = Bun.spawnSync(['git', ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr).trim();
    throw new Error(`git ${args.join(' ')} 失败：${stderr || `退出码 ${result.exitCode}`}`);
  }
}

function tagExists(tag: string): boolean {
  const result = Bun.spawnSync(['git', 'rev-parse', '-q', '--verify', `refs/tags/${tag}`], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  return result.exitCode === 0;
}

async function main(): Promise<void> {
  const { help, noGit, target } = parseBumpArgs(process.argv.slice(2));
  if (help) {
    console.log(`用法：${USAGE}`);
    return;
  }

  const pkgPath = path.resolve(process.cwd(), 'package.json');
  const raw = await readFile(pkgPath, 'utf8');
  const pkg = JSON.parse(raw) as { version?: string; [key: string]: unknown };
  if (typeof pkg.version !== 'string') {
    throw new Error('package.json 缺少有效的 version 字段');
  }

  const currentVersion = pkg.version;
  const nextVersion = computeNextVersion(currentVersion, target!);
  if (nextVersion === currentVersion) {
    throw new Error(`目标版本号与当前版本号相同：${currentVersion}`);
  }

  const tagName = `v${nextVersion}`;
  if (!noGit && tagExists(tagName)) {
    throw new Error(`Git Tag ${tagName} 已存在，已中止修改`);
  }

  pkg.version = nextVersion;
  await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

  if (!noGit) {
    runGit(['add', 'package.json']);
    runGit(buildBumpCommitArgs(currentVersion, nextVersion));
    runGit(['tag', '-a', tagName, '-m', tagName]);
  }

  console.log(
    noGit
      ? `版本号已更新：${currentVersion} -> ${nextVersion}（已跳过 Git 提交与打标）`
      : `版本号已更新并完成提交与打标：${currentVersion} -> ${nextVersion} (${tagName})`,
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[bump] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
