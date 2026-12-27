import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
// @ts-ignore
import ReactMarkdown from 'react-markdown';
// @ts-ignore
import remarkGfm from 'remark-gfm';
// @ts-ignore
import rehypeKatex from 'rehype-katex';
import { AlertCircle, Check, ChevronDown, Code2, Copy, Download, Maximize2, Minimize2, WrapText, X } from 'lucide-react';
import { SiteFavicon } from './site-favicon';
import { CopyButton, safeCopyTextToClipboard } from '../ui/copy-button';
import { MermaidDiagram, useResolvedTheme } from './mermaid-diagram';
import {
  createIncrementalHighlightSession,
  getCachedHighlightTokens,
  highlightCodeTokens,
  type HighlightLines,
  type IncrementalHighlightSession,
} from '../../lib/code-highlight/highlights-client';
import { Tooltip } from '../ui/tooltip';
import { LiveArtifact } from './live-artifact';
import { LocalFileLinkChip, LocalFilePathsContext, getLocalFileName, decodeLocalFileHref, isLocalFilePath, normalizeLocalImageMarkdown } from './local-file-link';
import { LinkHoverTooltip } from './link-hover-tooltip';
import { ReplyImage } from './image-gallery';
import { remarkRichMath } from '../../lib/markdown/remark-rich-math';
import { remarkAnswerStructure } from '../../lib/markdown/remark-answer-structure';
import { remarkReplyStructure } from '../../lib/markdown/remark-reply-structure';
import { parseAnswerVisual } from '../../lib/markdown/answer-visual';
import { normalizeSourceCitations } from '../../lib/imports/presentation';
import { AnswerVisual } from './answer-visual';

// Text paints immediately. Expensive code/diagram work is settled once its
// stream closes instead of retokenizing a growing block on every word.
export const MarkdownStreamContext = React.createContext(false);

// A provider may pause or stop midway through a native link. Keep its label
// readable until the destination is complete; never invent a clickable path.
function remarkIncompleteLocalLinks() {
  return (tree: any) => {
    const visit = (node: any) => {
      if (node.type === 'text') {
        node.value = String(node.value || '').replace(
          /\[([^\]\n]+)\]\(\s*#?eterx-local-file:[^\n)]*$/i, '$1',
        );
      } else if (node.type !== 'code' && node.type !== 'inlineCode' && Array.isArray(node.children)) {
        node.children.forEach(visit);
      }
    };
    visit(tree);
  };
}

/** Re-export remark/rehype plugins for use in other components */
export const remarkPlugins: any[] = [
  remarkGfm,
  remarkRichMath,
  remarkAnswerStructure,
  remarkIncompleteLocalLinks,
];
export const replyRemarkPlugins = [...remarkPlugins, remarkReplyStructure];

function rehypeAnswerMath() {
  return (tree: any, file: any) => rehypeKatex({
    // rehype-katex catches parse errors and renders them inline.
    strict: 'ignore',
    trust: false,
    errorColor: 'currentColor',
    output: 'htmlAndMathml',
    maxExpand: 1000,
    maxSize: 20,
    globalGroup: false,
    // KaTeX can mutate macros through \gdef. A fresh map per document keeps
    // one reply from changing another reply's equations on subsequent renders.
    macros: {
      '\\RR': '\\mathbb{R}',
      '\\NN': '\\mathbb{N}',
      '\\ZZ': '\\mathbb{Z}',
      '\\QQ': '\\mathbb{Q}',
      '\\CC': '\\mathbb{C}',
    },
  })(tree, file);
}
export const rehypePlugins: any[] = [rehypeAnswerMath];

const MERMAID_LANGUAGE_ALIASES = new Set(['mermaid', 'mmd']);
const PROTECTED_MARKDOWN_CODE_SPLIT = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`+[^`\n]*?`+)/g;

const slugify = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 80) || 'section';

const getNodeText = (value: any): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(getNodeText).join('');
  if (React.isValidElement(value)) return getNodeText((value.props as any)?.children);
  if (value.children) return getNodeText(value.children);
  if (value.value) return String(value.value);
  return '';
};

const getWebsiteLinkMeta = (href?: string) => {
  if (!href) return null;
  try {
    const url = new URL(href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const hostname = url.hostname.replace(/^www\./i, '');
    return {
      hostname,
      origin: url.origin,
    };
  } catch {
    return null;
  }
};

export const WebsiteLink = React.memo(({
  href,
  children,
  className = '',
  ...props
}: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
  const website = useMemo(() => getWebsiteLinkMeta(href), [href]);
  const localFiles = React.useContext(LocalFilePathsContext);
  const localPath = decodeLocalFileHref(href);
  if (localPath) return <LocalFileLinkChip filePath={localPath} compact />;

  if (!website) {
    const label = getNodeText(children).trim();
    const matchingFiles = [...new Set(localFiles.filter(path => getLocalFileName(path) === label))];
    if ((!href || !/^(?:#|[a-z][\w+.-]*:)/i.test(href)) && matchingFiles.length === 1) {
      return <LocalFileLinkChip filePath={matchingFiles[0]} compact />;
    }
    // Unknown relative/model-generated destinations must never navigate to
    // an application route in the external browser. Keep real page anchors.
    if (!href || !/^(?:#|mailto:|tel:)/i.test(href)) {
      return <span className="eterx-unresolved-file-link" title="This reference has no resolved local file or web address">{children}</span>;
    }
    return (
      <a
        className={`eterx-markdown-link font-medium underline-offset-3 transition-colors hover:underline ${className}`}
        href={href}
        {...props}
      >
        {children}
      </a>
    );
  }

  return (
    <LinkHoverTooltip text={href || ''}>
      <a
        className={`eterx-website-link ${className}`}
        target="_blank"
        rel="noopener noreferrer"
        href={href}
        data-website-url={href}
        aria-label={getNodeText(children) || website.hostname}
        {...props}
      >
        <SiteFavicon origin={website.origin} />
        <span className="eterx-website-link-label">{children}</span>
      </a>
    </LinkHoverTooltip>
  );
});
WebsiteLink.displayName = 'WebsiteLink';

const getMathSource = (node: any): string => {
  if (node?.tagName === 'annotation' && node.properties?.encoding === 'application/x-tex') return getNodeText(node);
  for (const child of node?.children || []) {
    const source = getMathSource(child);
    if (source) return source;
  }
  return '';
};

const ResponsiveMath = React.memo(({ children, className = '', source, ...props }:
  React.HTMLAttributes<HTMLSpanElement> & { source: string }) => (
  <span className="eterx-math-block">
    <span className={`${className} eterx-math-display eterx-scrollbar`} {...props}
      role="region" aria-label="Mathematical expression" tabIndex={0}>
      {children}
    </span>
    {source && <span className="eterx-math-actions"><MarkdownCopyAction text={source} label="Copy equation" /></span>}
  </span>
));
ResponsiveMath.displayName = 'ResponsiveMath';

// Preserve the model's Markdown. Presentation rules belong in prompts;
// the renderer must not invent tables, unwrap fences, guess math, or rewrite
// paths except to encode explicitly authored image destinations for Markdown.
// Private reasoning in provider text remains outside the answer.
const MARKDOWN_NORMALIZE_CACHE_LIMIT = 128;
const MARKDOWN_NORMALIZE_CACHE_MAX_LEN = 200_000;
const markdownNormalizeCache = new Map<string, string>();
export const normalizeMarkdownForRendering = (value: string) => {
  if (!value) return '';
  const raw = String(value);
  const canCache = raw.length <= MARKDOWN_NORMALIZE_CACHE_MAX_LEN;
  if (canCache) {
    const cached = markdownNormalizeCache.get(raw);
    if (cached !== undefined) return cached;
  }
  const text = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '');
  const normalized = text.split(PROTECTED_MARKDOWN_CODE_SPLIT).map(chunk => {
    if (/^(```|~~~|`)/.test(chunk)) return chunk;
    return normalizeLocalImageMarkdown(normalizeSourceCitations(chunk.replace(/<(analysis|thinking|reasoning|thought|scratchpad|reflection)\b[^>]*>[\s\S]*?<\/\1>/gi, '')));
  }).join('');
  if (canCache) {
    if (markdownNormalizeCache.size >= MARKDOWN_NORMALIZE_CACHE_LIMIT) {
      const oldest = markdownNormalizeCache.keys().next().value;
      if (oldest !== undefined) markdownNormalizeCache.delete(oldest);
    }
    markdownNormalizeCache.set(raw, normalized);
  }
  return normalized;
};

export const useClipboard = (text: string, timeout = 2000) => {
  const [result, setResult] = useState<{ copied: boolean } | null>(null);

  const copy = async () => {
    setResult({ copied: await safeCopyTextToClipboard(text) });
  };

  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), timeout);
    return () => clearTimeout(timer);
  }, [result, timeout]);

  return { copied: result?.copied === true, copyFailed: result?.copied === false, copy };
};

// Keep phrasing content valid when a display equation occurs inside a
// paragraph or list. The shared tooltip mounts a div, so use a native title
// here and a real keyboard-accessible button with a quiet live announcement.
const MarkdownCopyAction = ({ text, label }: { text: string; label: string }) => {
  const { copied, copy } = useClipboard(text);
  return <>
    <button type="button" className="eterx-content-copy" onClick={copy}
      title={copied ? 'Copied' : label} aria-label={copied ? 'Copied' : label}>
      {copied ? <Check aria-hidden="true" size={15} /> : <Copy aria-hidden="true" size={15} />}
    </button>
    <span className="sr-only" role="status">{copied ? 'Copied to clipboard' : ''}</span>
  </>;
};

type MarkdownTableProps = React.TableHTMLAttributes<HTMLTableElement> & {
  copyText: string;
  csv: string;
  label: string;
  rowCount: number;
  columnCount: number;
};

const MarkdownTable = ({ children, copyText, csv, label, rowCount, columnCount, ...props }: MarkdownTableProps) => {
  const [expanded, setExpanded] = useState(false);
  const regionId = useId();
  const tall = rowCount > 12;
  return <div className="eterx-table-block" data-expanded={expanded || !tall ? 'true' : 'false'}>
    <div className="eterx-table-toolbar">
      <span className="eterx-table-summary">
        Table{columnCount > 0 && <span>{rowCount} {rowCount === 1 ? 'row' : 'rows'} · {columnCount} {columnCount === 1 ? 'column' : 'columns'}</span>}
      </span>
      <div className="eterx-table-actions">
        <MarkdownCopyAction text={copyText} label="Copy table for a spreadsheet" />
        <button type="button" className="eterx-content-copy" title="Download CSV" aria-label="Download table as CSV"
          onClick={() => downloadTextFile(`\uFEFF${csv}`, 'eterx-table.csv', 'text/csv;charset=utf-8')}>
          <Download aria-hidden="true" size={15} />
        </button>
        {tall && <button type="button" className="eterx-content-copy"
          title={expanded ? 'Collapse table height' : 'Show full table height'}
          aria-label={expanded ? 'Collapse table height' : 'Show full table height'}
          aria-controls={regionId} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {expanded ? <Minimize2 aria-hidden="true" size={15} /> : <Maximize2 aria-hidden="true" size={15} />}
        </button>}
      </div>
    </div>
    <div id={regionId} className="eterx-markdown-table-wrap eterx-scrollbar" role="region" aria-label={label} tabIndex={0}>
      <table className="eterx-markdown-table" {...props}>{children}</table>
    </div>
  </div>;
};

const ChatTable = ({ children, className, copyText, csv, label, ...props }:
  Omit<MarkdownTableProps, 'rowCount' | 'columnCount'>) => {
  const [expanded, setExpanded] = useState(false);
  const expandedScroll = useRef<HTMLDivElement>(null);
  const { copied, copyFailed, copy } = useClipboard(copyText);
  const copyStatus = copied ? 'Table copied to clipboard' : copyFailed ? 'Could not copy table' : '';
  const CopyIcon = copied ? Check : copyFailed ? AlertCircle : Copy;
  const table = <table {...props} className={className ? `eterx-markdown-table ${className}` : 'eterx-markdown-table'}>{children}</table>;
  const exportActions = <>
    <Tooltip text={copyStatus || 'Copy table'} side="top" showOnFocus>
      <button type="button" className="eterx-chat-table-action" aria-label="Copy table" onClick={copy}>
        <CopyIcon size={16} aria-hidden="true" />
      </button>
    </Tooltip>
    <span className="sr-only" role="status">{copyStatus}</span>
    <Tooltip text="Download CSV" side="top" showOnFocus>
      <button type="button" className="eterx-chat-table-action" aria-label="Download table as CSV"
        onClick={() => downloadTextFile(`\uFEFF${csv}`, 'eterx-table.csv', 'text/csv;charset=utf-8')}>
        <Download size={16} aria-hidden="true" />
      </button>
    </Tooltip>
  </>;

  return <Dialog.Root open={expanded} onOpenChange={setExpanded}>
    <div className="eterx-chat-table">
      <div className="eterx-chat-table-actions" role="group" aria-label="Table actions">
        {exportActions}
        <Tooltip text="Expand table" side="top" showOnFocus>
          <Dialog.Trigger asChild>
            <button type="button" className="eterx-chat-table-action" aria-label="Expand table">
              <Maximize2 size={16} aria-hidden="true" />
            </button>
          </Dialog.Trigger>
        </Tooltip>
      </div>
      <div className="eterx-markdown-table-wrap" role="region" aria-label={label} tabIndex={0}>
        {table}
      </div>
    </div>
    <Dialog.Portal>
      <Dialog.Overlay className="eterx-chat-table-overlay" />
      <Dialog.Content className="eterx-chat-table-dialog" aria-describedby={undefined} onOpenAutoFocus={event => {
        event.preventDefault();
        expandedScroll.current?.focus({ preventScroll: true });
      }}>
        <header className="eterx-chat-table-dialog-header">
          <Dialog.Title className="eterx-chat-table-dialog-title">Expanded table</Dialog.Title>
          <div className="eterx-chat-table-actions" role="group" aria-label="Table actions">
            {exportActions}
            <Tooltip text="Close table" side="left" showOnFocus>
              <Dialog.Close asChild>
                <button type="button" className="eterx-chat-table-action" aria-label="Close table">
                  <X size={18} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </Tooltip>
          </div>
        </header>
        <div ref={expandedScroll} className="eterx-markdown-table-wrap" role="region" aria-label={label} tabIndex={0}
          onClick={event => {
            // The chat image viewer opens outside this dialog's focus scope.
            if (event.target instanceof Element && event.target.closest('.eterx-markdown-figure button')) {
              setExpanded(false);
            }
          }}>
          {table}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
};

type MarkdownTableNodeProps = React.TableHTMLAttributes<HTMLTableElement> & {
  node?: unknown;
  'data-table-copy'?: string;
  'data-table-csv'?: string;
  'data-table-label'?: string;
  'data-table-row-count'?: string | number;
  'data-table-column-count'?: string | number;
};

const RenderMarkdownTable = ({ node, 'data-table-copy': copyText = '', 'data-table-csv': csv = '',
  'data-table-label': label = 'Data table', 'data-table-row-count': rowCount = 0,
  'data-table-column-count': columnCount = 0, chatFeed = false, ...props }:
  MarkdownTableNodeProps & { chatFeed?: boolean }) => {
  const tableProps = { ...props, copyText: String(copyText), csv: String(csv), label: String(label) };
  return chatFeed ? <ChatTable {...tableProps} />
    : <MarkdownTable {...tableProps} rowCount={Number(rowCount)} columnCount={Number(columnCount)} />;
};

export const ChatMarkdownTable = (props: MarkdownTableNodeProps) => <RenderMarkdownTable {...props} chatFeed />;

const ToolbarButton = ({
  label,
  activeLabel,
  active = false,
  onClick,
  children,
}: {
  label: string;
  activeLabel?: string;
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) => (
  <Tooltip text={active && activeLabel ? activeLabel : label} side="bottom">
    <button
      type="button"
      onClick={onClick}
      className="eterx-markdown-tool-button inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.035] text-[#8C8A88] transition-all duration-200 hover:bg-white/[0.07] hover:text-[#E8E6E3] active:scale-95"
      aria-label={active && activeLabel ? activeLabel : label}
      data-active={active ? 'true' : 'false'}
    >
      {children}
    </button>
  </Tooltip>
);

const CopyToolbarButton = ({ text, label = 'Copy' }: { text: string; label?: string }) => {
  const { copied, copy } = useClipboard(text);
  return (
    <ToolbarButton label={label} activeLabel="Copied" active={copied} onClick={copy}>
      {copied ? <Check className="h-4 w-4 text-white" /> : <Copy className="h-4 w-4" />}
    </ToolbarButton>
  );
};

const downloadTextFile = (content: string, filename: string, type: string) => {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
};


const codeLanguageLabels: Record<string, string> = {
  text: 'Text', txt: 'Text', plaintext: 'Text',
  js: 'JavaScript', javascript: 'JavaScript', jsx: 'JSX',
  ts: 'TypeScript', typescript: 'TypeScript', tsx: 'TSX',
  json: 'JSON', jsonc: 'JSON', py: 'Python', python: 'Python',
  html: 'HTML', css: 'CSS', scss: 'SCSS', sql: 'SQL',
  sh: 'Shell', shell: 'Shell', bash: 'Bash', powershell: 'PowerShell',
  yml: 'YAML', yaml: 'YAML', md: 'Markdown', markdown: 'Markdown',
  c: 'C', cpp: 'C++', csharp: 'C#', go: 'Go', rust: 'Rust', java: 'Java',
};

const renderHighlightedTokens = (lines: HighlightLines) =>
  lines.map((line, lineIndex) => (
    <React.Fragment key={lineIndex}>
      {lineIndex > 0 ? '\n' : null}
      <span className="eterx-hl-line">
        {line.map((tok, tokIndex) => {
          const style: React.CSSProperties | undefined =
            tok.color || tok.fontStyle
              ? {
                  ...(tok.color ? { color: tok.color } : {}),
                  ...(tok.fontStyle && (tok.fontStyle & 1) ? { fontStyle: 'italic' } : {}),
                  ...(tok.fontStyle && (tok.fontStyle & 2) ? { fontWeight: 'bold' } : {}),
                  ...(tok.fontStyle && (tok.fontStyle & 4) ? { textDecoration: 'underline' } : {}),
                }
              : undefined;
          return style ? (
            <span key={tokIndex} style={style}>{tok.text}</span>
          ) : (
            <React.Fragment key={tokIndex}>{tok.text}</React.Fragment>
          );
        })}
      </span>
    </React.Fragment>
  ));

const CodeBlock = React.memo(({ language, content, forceSource = false, complete = false }: { language: string; content: string; forceSource?: boolean; complete?: boolean; [key: string]: any }) => {
  const streaming = React.useContext(MarkdownStreamContext) && !complete;
  const displayLanguage = language || 'text';
  const languageLabel = codeLanguageLabels[displayLanguage.toLowerCase()] || displayLanguage.toUpperCase();
  const [wrapLines, setWrapLines] = useState(() => ['text', 'txt', 'plaintext'].includes(displayLanguage.toLowerCase()));
  const [expanded, setExpanded] = useState(false);
  const theme = useResolvedTheme();
  const lineCount = Math.max(1, content.split(/\r?\n/).length);
  const isLong = lineCount > 32 || content.length > 3200;
  const scrollRef = useRef<HTMLDivElement>(null);
  const isMermaid = !forceSource && MERMAID_LANGUAGE_ALIASES.has(displayLanguage.toLowerCase());
  const currentKey = `${displayLanguage}:${theme}:${content}`;

  const [highlightState, setHighlightState] = useState<{
    key: string;
    tokens: HighlightLines | null;
  }>(() => ({
    key: currentKey,
    tokens: typeof window === 'undefined' ? null : getCachedHighlightTokens(content, displayLanguage, theme),
  }));
  const sessionRef = useRef<{ lang: string; theme: 'light' | 'dark'; session: IncrementalHighlightSession } | null>(null);
  const sessionInitRef = useRef<{ lang: string; theme: 'light' | 'dark' } | null>(null);
  const latestContentRef = useRef(content);
  latestContentRef.current = content;

  useEffect(() => {
    const node = scrollRef.current;
    if (!node || expanded || !isLong) return;
    const handleBeforeMatch = () => setExpanded(true);
    node.addEventListener('beforematch', handleBeforeMatch);
    return () => node.removeEventListener('beforematch', handleBeforeMatch);
  }, [expanded, isLong]);

  useEffect(() => () => {
    sessionRef.current?.session.dispose();
    sessionRef.current = null;
    sessionInitRef.current = null;
  }, []);

  useEffect(() => {
    if (isMermaid) return;

    let cancelled = false;
    const cached = getCachedHighlightTokens(content, displayLanguage, theme);
    if (cached) {
      setHighlightState({ key: currentKey, tokens: cached });
      return;
    }

    if (streaming) {
      const existing = sessionRef.current;
      if (existing && existing.lang === displayLanguage && existing.theme === theme) {
        const nextTokens = existing.session.update(content);
        if (nextTokens) setHighlightState({ key: currentKey, tokens: nextTokens });
        return;
      }
      const pending = sessionInitRef.current;
      if (pending && pending.lang === displayLanguage && pending.theme === theme) {
        return;
      }
      existing?.session.dispose();
      sessionRef.current = null;
      sessionInitRef.current = { lang: displayLanguage, theme };
      void createIncrementalHighlightSession(displayLanguage, theme).then((session) => {
        if (!session) {
          if (sessionInitRef.current?.lang === displayLanguage && sessionInitRef.current?.theme === theme) {
            sessionInitRef.current = null;
          }
          return;
        }
        if (
          cancelled ||
          sessionInitRef.current?.lang !== displayLanguage ||
          sessionInitRef.current?.theme !== theme
        ) {
          session.dispose();
          return;
        }
        sessionRef.current = { lang: displayLanguage, theme, session };
        const latest = latestContentRef.current;
        const nextTokens = session.update(latest);
        if (nextTokens) {
          setHighlightState({ key: `${displayLanguage}:${theme}:${latest}`, tokens: nextTokens });
        }
      });
      return () => {
        cancelled = true;
      };
    }

    if (sessionRef.current) {
      sessionRef.current.session.dispose();
      sessionRef.current = null;
    }
    sessionInitRef.current = null;
    void highlightCodeTokens(content, displayLanguage, theme).then((tokens) => {
      if (!cancelled && tokens) {
        setHighlightState({ key: currentKey, tokens });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [content, currentKey, displayLanguage, isMermaid, streaming, theme]);

  if (!streaming && isMermaid) {
    return (
      <MermaidDiagram
        chart={content}
        renderSource={(source) => <CodeBlock language="mermaid" content={source} forceSource />}
      />
    );
  }

  const tokens =
    highlightState.key === currentKey
      ? highlightState.tokens
      : typeof window === 'undefined'
        ? null
        : getCachedHighlightTokens(content, displayLanguage, theme);

  const codeContentStyle: React.CSSProperties = {
    margin: 0,
    background: 'var(--eterx-md-code-bg)',
    padding: '0.25rem var(--eterx-code-card-padding, 1.25rem) 1.1rem',
    width: wrapLines ? '100%' : 'max-content',
    minWidth: '100%',
    boxSizing: 'border-box',
    fontSize: '13px',
    lineHeight: 1.65,
    textAlign: 'left',
  };
  const codeTextStyle: React.CSSProperties = {
    fontFamily: 'var(--font-mono)',
    whiteSpace: wrapLines ? 'pre-wrap' : 'pre',
    overflowWrap: wrapLines ? 'anywhere' : 'normal',
    wordBreak: 'normal',
  };

  return (
    <div
      className={`eterx-markdown-code-block eterx-code-card group/code relative my-5 flex min-w-0 w-full max-w-full flex-col overflow-hidden shadow-none ${expanded ? 'eterx-code-expanded' : ''}`}
      data-language={displayLanguage}
    >
      <div className="eterx-markdown-code-header eterx-code-card-header" data-thread-find-ignore="true">
        <div className="eterx-code-card-title">
          <Code2 aria-hidden="true" className="h-[18px] w-[18px] shrink-0" strokeWidth={1.8} />
          <span className="truncate">{languageLabel}</span>
        </div>
        <div className="eterx-markdown-code-actions eterx-code-card-actions">
          <Tooltip text={wrapLines ? 'Disable wrap' : 'Wrap lines'} side="top" showOnFocus>
            <button
              type="button"
              className="eterx-code-card-action eterx-code-card-wrap"
              onClick={() => setWrapLines((value) => !value)}
              aria-label={wrapLines ? 'Disable wrap' : 'Wrap lines'}
              aria-pressed={wrapLines}
            >
              <WrapText className="h-[17px] w-[17px]" strokeWidth={1.8} />
            </button>
          </Tooltip>
          <CopyButton
            text={content}
            side="top"
            className="eterx-markdown-copy-button eterx-code-card-action eterx-code-card-copy"
          />
        </div>
      </div>
      <div
        ref={scrollRef}
        data-thread-find-fold={isLong && !expanded ? 'true' : undefined}
        className={`eterx-markdown-code-scroll eterx-scrollbar min-w-0 w-full max-w-full overflow-auto ${isLong && !expanded ? 'max-h-[520px]' : ''}`}
        tabIndex={0}
        role="region"
        aria-label={`${languageLabel} code block`}
      >
        <div
          className="eterx-markdown-code-content code-span min-w-full text-[12.5px] leading-relaxed font-mono"
          style={codeContentStyle}
        >
          <code style={codeTextStyle}>
            {tokens ? renderHighlightedTokens(tokens) : content}
          </code>
        </div>
      </div>
      {isLong && (
        <button
          type="button"
          data-thread-find-ignore="true"
          className="eterx-code-card-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>{expanded ? 'Collapse code' : 'Show full code'}</span>
          <ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 ${expanded ? 'rotate-180' : ''}`} />
        </button>
      )}
    </div>
  );
}, (prevProps, nextProps) => prevProps.content === nextProps.content && prevProps.language === nextProps.language
  && prevProps.forceSource === nextProps.forceSource && prevProps.complete === nextProps.complete);

const AnswerVisualBlock = React.memo(function AnswerVisualBlock({ source, complete }: { source: string; complete: boolean }) {
  const data = complete ? parseAnswerVisual(source) : null;
  return data ? <AnswerVisual data={data} /> : <CodeBlock language="json" content={source} complete />;
});

export const makeMarkdownHeading = (Tag: keyof React.JSX.IntrinsicElements, className: string) => {
  const Heading = ({ node, children, className: authoredClassName = '', ...props }: any) => {
    const text = getNodeText(children);
    const sourceLine = Number(node?.position?.start?.line || 0);
    const stableSuffix = sourceLine > 0 ? `-${ sourceLine }` : '';
    const id = props.id || `${ slugify(text) }${ stableSuffix }`;
    return React.createElement(
      Tag,
      {
        ...props,
        id,
        className: `${ className } eterx-answer-heading eterx-md-heading scroll-mt-28 ${authoredClassName}`,
      },
      children,
    );
  };
  return Heading;
};

export const markdownComponents = {
  span: ({ node, className = '', children, ...props }: any) => {
    const classes = String(className).split(/\s+/).filter(Boolean);
    // rehype-katex intentionally keeps rendering after a parse failure. Its
    // default error span exposes a red parser message and a browser tooltip;
    // keep the source readable as ordinary answer text instead.
    if (classes.includes('katex-error')) {
      const { style: _errorStyle, title: _errorTitle, ...fallbackProps } = props;
      return <span className="eterx-katex-fallback" title="Math source — this expression could not be rendered" {...fallbackProps}>{children}</span>;
    }
    return classes.includes('katex-display')
      ? <ResponsiveMath className={className} source={getMathSource(node)} {...props}>{children}</ResponsiveMath>
      : <span className={className} {...props}>{children}</span>;
  },
  code: function MarkdownCode({ inline, className, children, node, 'data-block-code': blockCode,
    'data-code-complete': codeComplete, 'data-answer-visual': answerVisual, ...props }: any) {
    const streaming = React.useContext(MarkdownStreamContext);
    const match = /language-([^\s]+)/.exec(className || '');
    const language = match ? match[1].toLowerCase() : '';
    const content = String(children).replace(/\n$/, '');
    const isInlineCode = inline === true || (
      inline !== false &&
      !blockCode && !node?.properties?.['data-block-code'] &&
      !language &&
      node?.position?.start?.line === node?.position?.end?.line
    );

    const complete = codeComplete === true || codeComplete === 'true';
    if (!isInlineCode && answerVisual) {
      if (streaming && !complete) return null;
      return <AnswerVisualBlock source={content} complete={complete} />;
    }

    if (!isInlineCode && streaming) {
      return <CodeBlock language={language} content={content} complete={complete} forceSource={!complete} {...props} />;
    }

    if (!isInlineCode && language === 'js-preview') {
      return <LiveArtifact js={content} title="JS Logic Preview" />;
    }

    if (!isInlineCode && language === 'html-preview') {
      return <LiveArtifact html={content} title="HTML Preview" />;
    }

    if (!isInlineCode && (language === 'react-preview' || language === 'preview')) {
      return <LiveArtifact html={content} title="Preview" />;
    }

    if (!isInlineCode) {
      return <CodeBlock language={language} content={content} {...props} />;
    }

    if (isLocalFilePath(content)) {
      return <LocalFileLinkChip filePath={content.trim()} compact />;
    }

    return (
      <code className="eterx-markdown-inline-code" {...props}>
        {children}
      </code>
    );
  },
  // CodeBlock renders its own accessible, scrollable container. ReactMarkdown
  // otherwise adds a <pre> around it, producing invalid <pre><div> nesting
  // and browser-dependent layout/scroll behaviour.
  pre: ({ children }: any) => <>{children}</>,
  p: ({ node, ...props }: any) => <p className="eterx-markdown-paragraph mb-3 break-words text-[13.5px] leading-[1.65] last:mb-0" {...props} />,
  a: ({ node, href, children, ...props }: any) => {
    const localPath = decodeLocalFileHref(href);
    if (localPath) {
      return <LocalFileLinkChip filePath={localPath} label={getNodeText(children)} compact />;
    }
    return <WebsiteLink href={href} {...props}>{children}</WebsiteLink>;
  },
  ul: ({ node, className = '', ...props }: any) => <ul className={`eterx-markdown-list mb-3 list-disc space-y-1 pl-5 marker:text-[#8C8A88] text-[13.5px] leading-[1.6] ${className}`} {...props} />,
  ol: ({ node, className = '', ...props }: any) => <ol className={`eterx-markdown-list mb-3 list-decimal space-y-1 pl-5 marker:text-[#8C8A88] text-[13.5px] leading-[1.6] ${className}`} {...props} />,
  li: ({ node, className = '', ...props }: any) => <li className={`eterx-markdown-list-item leading-[1.6] pl-0.5 ${className}`} {...props} />,
  input: ({ node, type, ...props }: any) => type === 'checkbox'
    ? <input type="checkbox" className="eterx-markdown-checkbox mr-2 h-3.5 w-3.5 translate-y-[2px] rounded-sm border-white/20 accent-[#E2765A]" {...props} disabled aria-label={props.checked ? 'Completed task' : 'Incomplete task'} />
    : <input type={type} {...props} />,
  h1: makeMarkdownHeading('h1', 'eterx-answer-heading-1'),
  h2: makeMarkdownHeading('h2', 'eterx-answer-heading-2'),
  h3: makeMarkdownHeading('h3', 'eterx-answer-heading-3'),
  h4: makeMarkdownHeading('h4', 'eterx-answer-heading-4'),
  h5: makeMarkdownHeading('h5', 'eterx-answer-heading-5'),
  h6: makeMarkdownHeading('h6', 'eterx-answer-heading-6'),
  strong: ({ node, ...props }: any) => <strong className="font-semibold tracking-normal" {...props} />,
  em: ({ node, ...props }: any) => <em className="italic" {...props} />,
  blockquote: ({ node, 'data-answer-details': detailsLabel, ...props }: any) => {
    if (detailsLabel) return <details className="eterx-answer-details">
      <summary>{detailsLabel}</summary>
      <div className="eterx-answer-details-body">{props.children}</div>
    </details>;
    const quoteText = getNodeText(node).trim().toLowerCase();
    const callout = quoteText.startsWith('warning:') || quoteText.startsWith('caution:')
      ? 'warning'
      : quoteText.startsWith('tip:') || quoteText.startsWith('note:') || quoteText.startsWith('important:')
        ? 'note'
        : 'quote';
    return (
      <blockquote
        className="eterx-markdown-callout my-3 rounded-lg border-l-[3px] border-[#E2765A] bg-[#222120]/70 px-3.5 py-2.5 text-[12.5px] leading-relaxed shadow-none backdrop-blur-xs"
        data-callout={callout}
        {...props}
      />
    );
  },
  hr: ({ node, ...props }: any) => <hr className="eterx-markdown-hr my-4 border-white/[0.08]" {...props} />,
  table: RenderMarkdownTable,
  thead: ({ node, ...props }: any) => <thead className="eterx-markdown-thead bg-white/[0.04] border-b border-white/[0.08]" {...props} />,
  tbody: ({ node, ...props }: any) => <tbody className="eterx-markdown-tbody" {...props} />,
  th: ({ node, style, ...props }: any) => <th scope="col" className="eterx-markdown-th border-b border-r border-white/[0.06] last:border-r-0 px-3 py-2 font-semibold" style={{ textAlign: 'start', ...style }} {...props} />,
  td: ({ node, style, ...props }: any) => <td className="eterx-markdown-td border-b border-r border-white/[0.04] last:border-r-0 px-3 py-2 align-top font-normal" style={{ textAlign: 'start', ...style }} {...props} />,
  tr: ({ node, ...props }: any) => <tr className="eterx-markdown-tr transition-colors hover:bg-white/[0.035] even:bg-white/[0.015]" {...props} />,
  img: ({ alt, src }: any) => <ReplyImage alt={alt} src={src} />,
};
