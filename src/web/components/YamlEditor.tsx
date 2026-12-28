import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import { yaml } from '@codemirror/lang-yaml';
import {
  HighlightStyle,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  highlightSelectionMatches,
  replaceAll,
  replaceNext,
  search,
  searchKeymap,
  setSearchQuery,
} from '@codemirror/search';
import { Annotation, EditorState } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
  type Panel,
} from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';

export interface YamlEditorHandle {
  getValue: () => string;
}

export interface YamlEditorStats {
  lines: number;
  length: number;
}

export interface YamlEditorProps {
  ref?: Ref<YamlEditorHandle>;
  initialValue?: string;
  value?: string;
  onChange?: (next: string) => void;
  readOnly?: boolean;
  ariaLabel?: string;
  placeholder?: string;
  onStatsChange?: (stats: YamlEditorStats) => void;
}

// 仿 VS Code Light+ / Clash Verge 浅色内嵌 YAML 编辑器配色，并修复 Ctrl+F 搜索栏换行与裁切
const vscodeLightTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      backgroundColor: '#ffffff',
      color: '#24292e',
      fontSize: '14px',
    },
    '.cm-scroller': {
      overflow: 'auto',
      colorScheme: 'light',
      fontFamily: 'var(--font-mono)',
      lineHeight: '1.55',
    },
    '.cm-content': {
      padding: '10px 0',
      caretColor: '#0f172a',
    },
    '.cm-placeholder': {
      color: '#94a3b8',
    },
    '&.cm-focused': {
      outline: 'none',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: '#0f172a',
    },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
      {
        backgroundColor: '#add6ff',
      },
    '.cm-activeLine': {
      backgroundColor: 'rgba(241, 245, 249, 0.85)',
    },
    '.cm-gutters': {
      backgroundColor: '#f8fafc',
      color: '#94a3b8',
      borderRight: '1px solid #e2e8f0',
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 4px 0 10px',
      minWidth: '34px',
    },
    '.cm-foldGutter': {
      width: '24px',
    },
    '.cm-foldGutter .cm-gutterElement': {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '24px',
      padding: '0',
      fontSize: '14px',
      lineHeight: '1',
      cursor: 'pointer',
      userSelect: 'none',
    },
    '.cm-fold-marker': {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '20px',
      height: '20px',
      borderRadius: '3px',
      color: '#64748b',
    },
    '.cm-foldGutter .cm-gutterElement:hover .cm-fold-marker': {
      color: '#0f172a',
      backgroundColor: '#e2e8f0',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'rgba(241, 245, 249, 0.85)',
      color: '#334155',
    },
    '.cm-foldPlaceholder': {
      backgroundColor: '#f1f5f9',
      border: '1px solid #cbd5e1',
      color: '#475569',
      borderRadius: '3px',
      padding: '0 4px',
    },
    '.cm-matchingBracket': {
      backgroundColor: 'rgba(14, 165, 233, 0.16)',
      outline: '1px solid #94a3b8',
    },
    '.cm-selectionMatch': {
      backgroundColor: 'rgba(250, 204, 21, 0.28)',
    },
    '.cm-searchMatch': {
      backgroundColor: 'rgba(251, 191, 36, 0.35)',
      outline: '1px solid rgba(217, 119, 6, 0.5)',
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
      backgroundColor: 'rgba(59, 130, 246, 0.28)',
    },
    '.cm-panels': {
      backgroundColor: '#f8fafc',
      color: '#334155',
      flexShrink: '0',
      zIndex: '2',
    },
    '.cm-panels.cm-panels-top': {
      borderBottom: '1px solid #e2e8f0',
    },
    '.cm-panels.cm-panels-bottom': {
      borderTop: '1px solid #e2e8f0',
      borderBottom: 'none',
    },
    '.cm-panel.cm-search': {
      position: 'relative',
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: '6px 8px',
      padding: '8px 34px 8px 10px',
      fontSize: '12px',
      lineHeight: '1.4',
      whiteSpace: 'normal',
      boxSizing: 'border-box',
    },
    '.cm-panel.cm-search br': {
      flexBasis: '100%',
      height: '0',
      margin: '0',
    },
    '.cm-panel.cm-search input, .cm-panel.cm-search button, .cm-panel.cm-search label': {
      margin: '0',
      verticalAlign: 'middle',
    },
    '.cm-panel.cm-search .cm-textfield': {
      height: '26px',
      width: '170px',
      maxWidth: '100%',
      backgroundColor: '#ffffff',
      color: '#0f172a',
      border: '1px solid #cbd5e1',
      borderRadius: '4px',
      padding: '2px 8px',
      fontSize: '12px',
      lineHeight: '1.2',
      boxSizing: 'border-box',
      outline: 'none',
    },
    '.cm-panel.cm-search .cm-textfield:focus': {
      borderColor: '#2563eb',
      boxShadow: '0 0 0 2px rgba(37, 99, 235, 0.12)',
    },
    '.cm-panel.cm-search .cm-button': {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      height: '26px',
      backgroundImage: 'none',
      backgroundColor: '#ffffff',
      color: '#334155',
      border: '1px solid #cbd5e1',
      borderRadius: '4px',
      padding: '0 9px',
      fontSize: '12px',
      lineHeight: '1.2',
      cursor: 'pointer',
      boxSizing: 'border-box',
    },
    '.cm-panel.cm-search .cm-button:hover': {
      backgroundColor: '#f1f5f9',
    },
    '.cm-panel.cm-search .cm-icon-btn': {
      width: '26px',
      padding: '0',
    },
    '.cm-panel.cm-search label': {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      fontSize: '12px',
      color: '#475569',
      cursor: 'pointer',
      userSelect: 'none',
      whiteSpace: 'nowrap',
    },
    '.cm-panel.cm-search input[type="checkbox"]': {
      width: '13px',
      height: '13px',
      cursor: 'pointer',
      accentColor: '#2563eb',
    },
    '.cm-panel.cm-search [name="close"]': {
      position: 'absolute',
      top: '8px',
      right: '8px',
      width: '22px',
      height: '22px',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: '4px',
      border: 'none',
      backgroundColor: 'transparent',
      color: '#64748b',
      fontSize: '16px',
      lineHeight: '1',
      padding: '0',
      cursor: 'pointer',
    },
    '.cm-panel.cm-search [name="close"]:hover': {
      backgroundColor: '#e2e8f0',
      color: '#0f172a',
    },
  },
  { dark: false },
);

const vscodeLightHighlight = HighlightStyle.define([
  { tag: [t.propertyName, t.labelName], color: '#0451a5' },
  { tag: [t.string, t.special(t.string)], color: '#a31515' },
  { tag: [t.number, t.integer, t.float], color: '#098658' },
  { tag: [t.bool, t.null, t.atom], color: '#0000ff' },
  { tag: t.comment, color: '#008000', fontStyle: 'italic' },
  { tag: [t.keyword, t.operatorKeyword], color: '#af00db' },
  { tag: [t.typeName, t.className, t.attributeName], color: '#267f99' },
  { tag: [t.punctuation, t.separator], color: '#64748b' },
  { tag: t.meta, color: '#795e26' },
]);

const CHEVRON_UP_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10l4-4 4 4"/></svg>';
const CHEVRON_DOWN_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>';
const CHEVRON_RIGHT_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4l4 4-4 4"/></svg>';
const CLOSE_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

function makeIconButton(
  svg: string,
  label: string,
  title: string,
  onClick: () => void,
  className = 'cm-button cm-icon-btn',
): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.setAttribute('aria-label', label);
  btn.title = title;
  btn.innerHTML = svg;
  btn.addEventListener('click', onClick);
  return btn;
}

// 自定义简洁搜索栏：移除无用的 all 按钮，用 ↑/↓ SVG 图标替代 next/previous，只读态隐藏替换行
function createSearchPanel(view: EditorView): Panel {
  const dom = document.createElement('div');
  dom.className = 'cm-panel cm-search';

  const query0 = getSearchQuery(view.state);
  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.name = 'search';
  searchInput.className = 'cm-textfield';
  searchInput.placeholder = '查找...';
  searchInput.setAttribute('aria-label', '查找');
  searchInput.setAttribute('main-field', 'true');
  searchInput.value = query0.search;

  const caseBox = document.createElement('input');
  caseBox.type = 'checkbox';
  caseBox.checked = query0.caseSensitive;

  const regexBox = document.createElement('input');
  regexBox.type = 'checkbox';
  regexBox.checked = query0.regexp;

  const wordBox = document.createElement('input');
  wordBox.type = 'checkbox';
  wordBox.checked = query0.wholeWord;

  const replaceInput = document.createElement('input');
  replaceInput.type = 'text';
  replaceInput.name = 'replace';
  replaceInput.className = 'cm-textfield';
  replaceInput.placeholder = '替换为...';
  replaceInput.setAttribute('aria-label', '替换为');
  replaceInput.value = query0.replace;

  const commitQuery = () => {
    const next = new SearchQuery({
      search: searchInput.value,
      replace: replaceInput.value,
      caseSensitive: caseBox.checked,
      regexp: regexBox.checked,
      wholeWord: wordBox.checked,
    });
    if (!next.eq(getSearchQuery(view.state))) {
      view.dispatch({ effects: setSearchQuery.of(next) });
    }
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitQuery();
      if (e.shiftKey) findPrevious(view);
      else findNext(view);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeSearchPanel(view);
      view.focus();
    }
  };

  searchInput.addEventListener('input', commitQuery);
  searchInput.addEventListener('keydown', handleKeyDown);
  caseBox.addEventListener('change', commitQuery);
  regexBox.addEventListener('change', commitQuery);
  wordBox.addEventListener('change', commitQuery);

  const makeCheck = (box: HTMLInputElement, text: string) => {
    const label = document.createElement('label');
    label.append(box, text);
    return label;
  };

  dom.append(
    searchInput,
    makeIconButton(CHEVRON_UP_SVG, '上一个', '上一个（Shift+Enter）', () => {
      commitQuery();
      findPrevious(view);
    }),
    makeIconButton(CHEVRON_DOWN_SVG, '下一个', '下一个（Enter）', () => {
      commitQuery();
      findNext(view);
    }),
    makeCheck(caseBox, '区分大小写'),
    makeCheck(regexBox, '正则'),
    makeCheck(wordBox, '全词'),
  );

  if (!view.state.readOnly) {
    replaceInput.addEventListener('input', commitQuery);
    replaceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitQuery();
        replaceNext(view);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeSearchPanel(view);
        view.focus();
      }
    });
    const replaceBtn = document.createElement('button');
    replaceBtn.type = 'button';
    replaceBtn.name = 'replace';
    replaceBtn.className = 'cm-button';
    replaceBtn.textContent = '替换';
    replaceBtn.addEventListener('click', () => {
      commitQuery();
      replaceNext(view);
    });
    const replaceAllBtn = document.createElement('button');
    replaceAllBtn.type = 'button';
    replaceAllBtn.name = 'replaceAll';
    replaceAllBtn.className = 'cm-button';
    replaceAllBtn.textContent = '全部替换';
    replaceAllBtn.addEventListener('click', () => {
      commitQuery();
      replaceAll(view);
    });
    const br = document.createElement('br');
    dom.append(br, replaceInput, replaceBtn, replaceAllBtn);
  }

  const closeBtn = makeIconButton(
    CLOSE_SVG,
    '关闭搜索',
    '关闭（Esc）',
    () => {
      closeSearchPanel(view);
      view.focus();
    },
    'cm-search-close',
  );
  closeBtn.name = 'close';
  dom.append(closeBtn);

  return {
    top: true,
    dom,
    update(update) {
      for (const tr of update.transactions) {
        for (const eff of tr.effects) {
          if (eff.is(setSearchQuery)) {
            const q = eff.value;
            if (searchInput.value !== q.search) searchInput.value = q.search;
            if (replaceInput.value !== q.replace) replaceInput.value = q.replace;
            caseBox.checked = q.caseSensitive;
            regexBox.checked = q.regexp;
            wordBox.checked = q.wholeWord;
          }
        }
      }
    },
  };
}

const EXTERNAL_SYNC = Annotation.define<boolean>();

/**
 * 基于 CodeMirror 6 的虚拟化 YAML 编辑器（仅渲染可视视口内行）。
 * 同时支持受控（value + onChange）与非受控（initialValue + ref.getValue），
 * 外部 value 更新时原地 dispatch 变更而不销毁重建 EditorView。
 */
export default function YamlEditor({
  ref,
  initialValue,
  value,
  onChange,
  readOnly = false,
  ariaLabel = 'YAML 编辑器',
  placeholder,
  onStatsChange,
}: YamlEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onStatsChangeRef = useRef(onStatsChange);
  const onChangeRef = useRef(onChange);
  const initialDocRef = useRef(value ?? initialValue ?? '');
  onStatsChangeRef.current = onStatsChange;
  onChangeRef.current = onChange;
  initialDocRef.current = value ?? initialValue ?? '';

  useImperativeHandle(ref, () => ({
    getValue: () => viewRef.current?.state.doc.toString() ?? initialDocRef.current,
  }));

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const extensions = [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter({
        markerDOM: (open) => {
          const icon = document.createElement('span');
          icon.className = 'cm-fold-marker';
          icon.title = open ? '折叠' : '展开';
          icon.setAttribute('aria-label', open ? '折叠' : '展开');
          icon.innerHTML = open ? CHEVRON_DOWN_SVG : CHEVRON_RIGHT_SVG;
          return icon;
        },
      }),
      drawSelection(),
      dropCursor(),
      indentOnInput(),
      syntaxHighlighting(vscodeLightHighlight),
      bracketMatching(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true, createPanel: createSearchPanel }),
      yaml(),
      vscodeLightTheme,
      EditorView.contentAttributes.of({
        'aria-label': ariaLabel,
        'data-yaml-editor': 'true',
        // 只读态下 contenteditable=false 会失去默认聚焦能力，显式加 tabindex=0 让 Ctrl+F 正常触发编辑器内搜索
        ...(readOnly ? { tabindex: '0' } : {}),
      }),
      EditorState.readOnly.of(readOnly),
      EditorView.editable.of(!readOnly),
      keymap.of([
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
        ...foldKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        const doc = update.state.doc;
        onStatsChangeRef.current?.({
          lines: doc.lines,
          length: doc.length,
        });
        // 仅在非外部同步事务时回调 onChange，完整覆盖输入、粘贴、查找替换与缩进且杜绝回声循环
        if (
          onChangeRef.current &&
          !update.transactions.every((tr) => Boolean(tr.annotation(EXTERNAL_SYNC)))
        ) {
          onChangeRef.current(doc.toString());
        }
      }),
    ];

    if (placeholder) {
      extensions.push(cmPlaceholder(placeholder));
    }

    const view = new EditorView({
      state: EditorState.create({ doc: initialDocRef.current, extensions }),
      parent: host,
    });
    viewRef.current = view;
    onStatsChangeRef.current?.({
      lines: view.state.doc.lines,
      length: view.state.doc.length,
    });

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [readOnly, ariaLabel, placeholder]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || value === undefined) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
      annotations: EXTERNAL_SYNC.of(true),
    });
  }, [value]);

  return <div ref={hostRef} className="h-full w-full" />;
}
