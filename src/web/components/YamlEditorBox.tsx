import { Suspense, lazy, useState, type ReactNode, type Ref } from 'react';
import type { YamlEditorHandle, YamlEditorProps, YamlEditorStats } from './YamlEditor.tsx';

export const loadYamlEditor = () => import('./YamlEditor.tsx');
const LazyYamlEditor = lazy(loadYamlEditor);

interface YamlEditorBoxProps extends Omit<YamlEditorProps, 'onStatsChange' | 'ref'> {
  ref?: Ref<YamlEditorHandle>;
  heightClass?: string;
  header?: ReactNode;
  borderless?: boolean;
}

/** 统一懒加载 YAML 编辑器外框：自带行数/字符数状态栏与快捷键提示 */
export function YamlEditorBox({
  ref,
  heightClass = 'h-[360px]',
  header,
  borderless = false,
  readOnly = false,
  ...editorProps
}: YamlEditorBoxProps) {
  const [stats, setStats] = useState<YamlEditorStats>({ lines: 0, length: 0 });

  return (
    <div
      className={
        borderless
          ? 'overflow-hidden'
          : 'overflow-hidden rounded-lg border border-slate-300 bg-white'
      }
    >
      {header}
      <div className={`${heightClass} w-full overflow-hidden`}>
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center bg-white text-xs text-slate-400">
              正在加载编辑器...
            </div>
          }
        >
          <LazyYamlEditor
            ref={ref}
            readOnly={readOnly}
            onStatsChange={setStats}
            {...editorProps}
          />
        </Suspense>
      </div>
      <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-500">
        <span className="tabular-nums">
          {stats.lines.toLocaleString()} 行 · {stats.length.toLocaleString()} 字符
        </span>
        <span>{readOnly ? '只读 · YAML · Ctrl+F 搜索' : 'YAML · UTF-8 · Ctrl+F 搜索 · Tab 缩进'}</span>
      </div>
    </div>
  );
}
