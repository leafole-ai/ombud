import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Square } from 'lucide-react';
import { Spinner } from './Markdown';

interface ComposerProps {
  disabledReason?: string | null;
  isRunning: boolean;
  onSend: (content: string) => void;
  onStop: () => void;
}

export function Composer({ disabledReason, isRunning, onSend, onStop }: ComposerProps) {
  const [value, setValue] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const handler = (event: Event): void => {
      const detail = (event as CustomEvent<string>).detail;
      if (typeof detail === 'string' && detail) {
        setValue(detail);
        textareaRef.current?.focus();
      }
    };
    window.addEventListener('diamind:suggest', handler);
    return () => window.removeEventListener('diamind:suggest', handler);
  }, []);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(180, textarea.scrollHeight)}px`;
  }, [value]);

  const submit = (): void => {
    const content = value.trim();
    if (!content || disabledReason || isRunning) return;
    setValue('');
    onSend(content);
  };

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label className="sr-only" htmlFor="diamind-composer">
        Mensagem para o Diamind
      </label>
      <textarea
        id="diamind-composer"
        ref={textareaRef}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            submit();
          }
        }}
        placeholder="Descreva a tarefa… (Enter para enviar, Shift+Enter para nova linha)"
        rows={1}
        disabled={Boolean(disabledReason)}
        aria-describedby="composer-hint"
      />
      <div className="composer-foot">
        <span id="composer-hint" className="composer-hint">
          {disabledReason ?? 'O Diamind pode inspecionar e editar arquivos e executar comandos autorizados neste workspace.'}
        </span>
        {isRunning ? (
          <button type="button" className="button button-danger" onClick={onStop}>
            <Square size={14} /> Parar
          </button>
        ) : (
          <button type="submit" className="send-button" disabled={!value.trim() || Boolean(disabledReason)} aria-label="Enviar mensagem">
            {isRunning ? <Spinner size={15} /> : <ArrowUp size={17} />}
          </button>
        )}
      </div>
    </form>
  );
}
