import { useEffect, useMemo, useRef, useState } from 'react';
import { getRegexError } from '../../shared/pipeline.ts';
import type { NodeRuleConfig, RenameReplaceRule } from '../../shared/schema.ts';

interface RegexLineError {
  line: number;
  pattern: string;
  message: string;
}

/** 仅按换行切分，避免把正则量词（如 {1,3}）里的逗号误拆成多条条件 */
function splitPatternLines(text: string): string[] {
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

function validatePatternLines(text: string): RegexLineError[] {
  const errors: RegexLineError[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const err = getRegexError(trimmed);
    if (err) {
      errors.push({ line: i + 1, pattern: trimmed, message: err });
    }
  }
  return errors;
}

interface NodeRuleEditorProps {
  value: NodeRuleConfig;
  onChange: (next: NodeRuleConfig) => void;
}

/** 节点筛选与重命名编辑器（默认不区分大小写正则匹配） */
export function NodeRuleEditor({ value, onChange }: NodeRuleEditorProps) {
  const patch = (partial: Partial<NodeRuleConfig>) => onChange({ ...value, ...partial });

  // 维护原始文本草稿，防止输入末尾回车或首尾空格时被规范化逻辑立刻吃掉
  const [includeText, setIncludeText] = useState(() => value.include.join('\n'));
  const [excludeText, setExcludeText] = useState(() => value.exclude.join('\n'));
  const lastIncludeRef = useRef(value.include);
  const lastExcludeRef = useRef(value.exclude);

  useEffect(() => {
    if (value.include !== lastIncludeRef.current) {
      lastIncludeRef.current = value.include;
      setIncludeText(value.include.join('\n'));
    }
  }, [value.include]);

  useEffect(() => {
    if (value.exclude !== lastExcludeRef.current) {
      lastExcludeRef.current = value.exclude;
      setExcludeText(value.exclude.join('\n'));
    }
  }, [value.exclude]);

  // 为替换行生成仅前端使用的稳定 key，避免排序/删除时输入框焦点错乱或污染后端 Schema
  const nextRowIdRef = useRef(1);
  const rowKeysRef = useRef<number[]>([]);
  if (rowKeysRef.current.length !== value.replacements.length) {
    rowKeysRef.current = value.replacements.map(() => nextRowIdRef.current++);
  }

  const includeErrors = useMemo(() => validatePatternLines(includeText), [includeText]);
  const excludeErrors = useMemo(() => validatePatternLines(excludeText), [excludeText]);

  const handleIncludeChange = (raw: string) => {
    setIncludeText(raw);
    const parsed = splitPatternLines(raw);
    lastIncludeRef.current = parsed;
    patch({ include: parsed });
  };

  const handleExcludeChange = (raw: string) => {
    setExcludeText(raw);
    const parsed = splitPatternLines(raw);
    lastExcludeRef.current = parsed;
    patch({ exclude: parsed });
  };

  const addReplacement = () => {
    rowKeysRef.current = [...rowKeysRef.current, nextRowIdRef.current++];
    patch({
      replacements: [...value.replacements, { from: '', to: '', enabled: true }],
    });
  };

  const updateReplacement = (idx: number, partial: Partial<RenameReplaceRule>) => {
    const next = value.replacements.map((item, i) => (i === idx ? { ...item, ...partial } : item));
    patch({ replacements: next });
  };

  const moveReplacement = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= value.replacements.length) return;
    const next = [...value.replacements];
    const [item] = next.splice(idx, 1);
    next.splice(target, 0, item!);
    const nextKeys = [...rowKeysRef.current];
    const [key] = nextKeys.splice(idx, 1);
    nextKeys.splice(target, 0, key!);
    rowKeysRef.current = nextKeys;
    patch({ replacements: next });
  };

  const removeReplacement = (idx: number) => {
    rowKeysRef.current = rowKeysRef.current.filter((_, i) => i !== idx);
    patch({ replacements: value.replacements.filter((_, i) => i !== idx) });
  };

  return (
    <div className="space-y-4">
      {/* 1. 节点筛选（默认不区分大小写正则） */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <h4 className="text-xs font-semibold tracking-wide text-slate-600 uppercase">
            1. 节点筛选
          </h4>
          <span className="text-xs text-slate-400">默认正则匹配（忽略大小写，每行一条）</span>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="text-xs text-slate-500">包含（空=全部）</span>
            <textarea
              rows={3}
              className={`input font-mono text-xs ${
                includeErrors.length > 0 ? 'border-red-400 focus:border-red-500 focus:ring-red-200' : ''
              }`}
              placeholder={'香港|HK\n新加坡|SG'}
              value={includeText}
              onChange={(e) => handleIncludeChange(e.target.value)}
            />
            {includeErrors.map((err) => (
              <p key={`${err.line}-${err.pattern}`} className="text-xs text-red-600">
                第 {err.line} 行正则无效：{err.message}
              </p>
            ))}
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-500">排除（命中即剔除）</span>
            <textarea
              rows={3}
              className={`input font-mono text-xs ${
                excludeErrors.length > 0 ? 'border-red-400 focus:border-red-500 focus:ring-red-200' : ''
              }`}
              placeholder={'剩余流量|到期\n官网'}
              value={excludeText}
              onChange={(e) => handleExcludeChange(e.target.value)}
            />
            {excludeErrors.map((err) => (
              <p key={`${err.line}-${err.pattern}`} className="text-xs text-red-600">
                第 {err.line} 行正则无效：{err.message}
              </p>
            ))}
          </label>
        </div>
      </div>

      {/* 2. 重命名 */}
      <div className="space-y-2 border-t border-slate-100 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <h4 className="text-xs font-semibold tracking-wide text-slate-600 uppercase">
            2. 重命名
          </h4>
          <span className="text-xs text-slate-400">
            先替换后拼前后缀 · 变量：<code className="text-slate-500">{'{source}'}</code>{' '}
            <code className="text-slate-500">{'{type}'}</code>{' '}
            <code className="text-slate-500">{'{index}'}</code>{' '}
            <code className="text-slate-500">{'{index:02}'}</code>（宽度 1–10）
          </span>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block min-w-0 space-y-1">
            <span className="text-xs text-slate-500">统一前缀</span>
            <input
              type="text"
              className="input"
              placeholder="如 [{source}] "
              value={value.prefix}
              onChange={(e) => patch({ prefix: e.target.value })}
            />
          </label>
          <label className="block min-w-0 space-y-1">
            <span className="text-xs text-slate-500">统一后缀</span>
            <input
              type="text"
              className="input"
              placeholder="如 [{index}]"
              value={value.suffix}
              onChange={(e) => patch({ suffix: e.target.value })}
            />
          </label>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-500">查找替换表（按顺序正则替换）</span>
            <button
              type="button"
              className="min-h-[32px] px-1.5 text-xs text-blue-600 hover:underline cursor-pointer sm:min-h-0 sm:px-0"
              onClick={addReplacement}
            >
              + 添加替换
            </button>
          </div>
          {value.replacements.length === 0 ? (
            <p className="text-xs text-slate-400">暂无替换规则</p>
          ) : (
            <div className="space-y-1.5">
              {value.replacements.map((rep, idx) => {
                const regexError = rep.enabled && rep.from ? getRegexError(rep.from) : null;
                return (
                  <div key={rowKeysRef.current[idx]} className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <input
                        type="checkbox"
                        className="shrink-0"
                        checked={rep.enabled}
                        onChange={(e) => updateReplacement(idx, { enabled: e.target.checked })}
                        title="启用"
                      />
                      <input
                        type="text"
                        className={`input flex-1 min-w-[90px] font-mono text-xs ${
                          regexError ? 'border-red-400 focus:border-red-500 focus:ring-red-200' : ''
                        }`}
                        placeholder="正则查找"
                        value={rep.from}
                        onChange={(e) => updateReplacement(idx, { from: e.target.value })}
                      />
                      <span className="shrink-0 text-xs text-slate-400">→</span>
                      <input
                        type="text"
                        className="input flex-1 min-w-[90px] font-mono text-xs"
                        placeholder="替换为"
                        value={rep.to}
                        onChange={(e) => updateReplacement(idx, { to: e.target.value })}
                      />
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveReplacement(idx, -1)}
                        className="flex min-h-[28px] min-w-[28px] items-center justify-center px-1 text-xs text-slate-500 hover:text-slate-900 disabled:text-slate-300 disabled:cursor-not-allowed cursor-pointer sm:min-h-0 sm:min-w-0"
                        aria-label="上移替换规则"
                        title="上移"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        disabled={idx === value.replacements.length - 1}
                        onClick={() => moveReplacement(idx, 1)}
                        className="flex min-h-[28px] min-w-[28px] items-center justify-center px-1 text-xs text-slate-500 hover:text-slate-900 disabled:text-slate-300 disabled:cursor-not-allowed cursor-pointer sm:min-h-0 sm:min-w-0"
                        aria-label="下移替换规则"
                        title="下移"
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        onClick={() => removeReplacement(idx)}
                        className="flex min-h-[28px] min-w-[28px] items-center justify-center px-1.5 text-xs text-slate-400 hover:text-red-600 cursor-pointer sm:min-h-0 sm:min-w-0"
                        aria-label="删除替换规则"
                        title="删除"
                      >
                        ✕
                      </button>
                    </div>
                    {regexError && (
                      <p className="pl-5 text-xs text-red-600">正则无效：{regexError}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
