import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { buildBumpCommitArgs, computeNextVersion, parseBumpArgs } from '../../scripts/bump.ts';

const BUMP_SCRIPT = path.resolve(import.meta.dirname, '../../scripts/bump.ts');

describe('语义化版本 bump 计算', () => {
  test('支持 patch / minor / major / 显式版本号', () => {
    expect(computeNextVersion('0.1.0', 'patch')).toBe('0.1.1');
    expect(computeNextVersion('0.1.5', 'minor')).toBe('0.2.0');
    expect(computeNextVersion('1.2.3', 'major')).toBe('2.0.0');
    expect(computeNextVersion('0.1.0', '1.0.0')).toBe('1.0.0');
  });

  test('拒绝非法当前版本、非法目标参数与前导零版本号', () => {
    expect(() => computeNextVersion('invalid', 'patch')).toThrow();
    expect(() => computeNextVersion('01.2.3', 'patch')).toThrow();
    expect(() => computeNextVersion('0.02.3', 'patch')).toThrow();
    expect(() => computeNextVersion('0.1.0', 'beta')).toThrow();
    expect(() => computeNextVersion('0.1.0', '0.1')).toThrow();
    expect(() => computeNextVersion('0.1.0', '01.2.3')).toThrow();
    expect(() => computeNextVersion('0.1.0', '1.02.3')).toThrow();
    expect(() => computeNextVersion('0.1.0', '1.2.03')).toThrow();
  });

  test('参数解析支持 --no-git / --help / -h 并拒绝未知参数与多余位置参数', () => {
    expect(parseBumpArgs(['patch'])).toEqual({ help: false, noGit: false, target: 'patch' });
    expect(parseBumpArgs(['patch', '--no-git'])).toEqual({
      help: false,
      noGit: true,
      target: 'patch',
    });
    expect(parseBumpArgs(['--help'])).toEqual({ help: true, noGit: false, target: undefined });
    expect(parseBumpArgs(['-h'])).toEqual({ help: true, noGit: false, target: undefined });

    expect(() => parseBumpArgs([])).toThrow('用法：');
    expect(() => parseBumpArgs(['patch', '--dry-run'])).toThrow('未知参数');
    expect(() => parseBumpArgs(['--unknown'])).toThrow('未知参数');
    expect(() => parseBumpArgs(['--help', '--bogus'])).toThrow('未知参数');
    expect(() => parseBumpArgs(['patch', 'minor'])).toThrow('多余的参数');
  });

  test('提交命令通过 pathspec 限定仅提交 package.json', () => {
    expect(buildBumpCommitArgs('0.1.0', '0.1.1')).toEqual([
      'commit',
      '-m',
      'chore(release): 发布 v0.1.1',
      '-m',
      '- 将版本号由 0.1.0 更新为 0.1.1',
      '--',
      'package.json',
    ]);
  });

  test('CLI 拒绝未知参数、支持 --help，且临时仓库提交不会卷入其他已暂存文件', () => {
    const helpRes = spawnSync('bun', [BUMP_SCRIPT, '--help'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('用法：');

    const badRes = spawnSync('bun', [BUMP_SCRIPT, 'patch', '--unknown'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(badRes.status).not.toBe(0);
    expect(badRes.stderr).toContain('未知参数');

    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'mihomo-sub-bump-'));
    const git = (args: string[]) => {
      const res = spawnSync('git', args, {
        cwd: tempDir,
        encoding: 'utf8',
        windowsHide: true,
      });
      if (res.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      }
      return res.stdout.trim();
    };

    try {
      git(['init']);
      git(['config', 'user.name', 'Test User']);
      git(['config', 'user.email', 'test@example.com']);

      writeFileSync(path.join(tempDir, 'package.json'), '{\n  "name": "demo",\n  "version": "0.1.0"\n}\n');
      git(['add', 'package.json']);
      git(['commit', '-m', 'init']);

      // 暂存一个无关文件，验证 bump 提交只包含 package.json
      writeFileSync(path.join(tempDir, 'other.txt'), 'staged unrelated change\n');
      git(['add', 'other.txt']);

      const bumpRes = spawnSync('bun', [BUMP_SCRIPT, 'patch'], {
        cwd: tempDir,
        encoding: 'utf8',
        windowsHide: true,
      });
      expect(bumpRes.status).toBe(0);

      const pkg = JSON.parse(readFileSync(path.join(tempDir, 'package.json'), 'utf8')) as {
        version: string;
      };
      expect(pkg.version).toBe('0.1.1');
      expect(git(['show', '--name-only', '--format=', 'HEAD'])).toBe('package.json');
      expect(git(['diff', '--cached', '--name-only'])).toBe('other.txt');
      expect(git(['tag', '-l'])).toBe('v0.1.1');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
