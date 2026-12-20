import type { ReactNode } from 'react';
import { CheckCircle2, Copy, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';

export function Markdown({ children }: { children: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[rehypeHighlight]}
      components={{
        code({ className, children, ...props }) {
          const text = String(children ?? '').replace(/\n$/, '');
          const isInline = !className && !text.includes('\n');
          if (isInline) {
            return (
              <code className="inline-code" {...props}>
                {text}
              </code>
            );
          }
          return (
            <span className="code-block">
              <span className="code-block-head">
                <span>{className?.replace('language-', '') || 'código'}</span>
                <CopyCodeButton text={text} />
              </span>
              <code className={className} {...props}>
                {text}
              </code>
            </span>
          );
        },
        a({ children, href }) {
          return (
            <a href={href} target="_blank" rel="noreferrer noopener">
              {children}
            </a>
          );
        },
      }}
    >
      {children}
    </ReactMarkdown>
  );
}

function CopyCodeButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // Clipboard pode estar indisponível em contextos sem permissão.
    }
  };

  return (
    <button type="button" className="copy-button" onClick={() => void copy()} aria-label="Copiar código">
      {copied ? <CheckCircle2 size={13} /> : <Copy size={13} />}
      {copied ? 'Copiado' : 'Copiar'}
    </button>
  );
}

export function Spinner({ size = 16 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />;
}

export function StatusIcon({ kind }: { kind: 'ok' | 'error' | 'info' | 'warning' }) {
  if (kind === 'ok') return <CheckCircle2 size={16} className="tone-ok" />;
  if (kind === 'error') return <XCircle size={16} className="tone-error" />;
  return <span className={`status-dot tone-dot-${kind}`} aria-hidden="true" />;
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="section-title-row">
      <h2>{children}</h2>
      {right}
    </div>
  );
}
