import { useState } from 'react';
import { Play, TerminalSquare, Ban } from 'lucide-react';
import { runInTerminal, isRunnableCommand, HIDDEN_CHARS_REFUSAL } from './terminal-bus';
import { Button } from '../../components/ui/button';

/**
 * A button in a note that runs one command in the workspace terminal:
 * `<Run label="Open in VS Code" cmd="code ." />`
 * Security: notes are untrusted, so the command is always shown beside the
 * label (a label alone is a phishing surface). One visible line only: newlines,
 * bidi, zero-width and C1 characters are refused visibly (isRunnableCommand).
 * It runs in the terminal panel the click reveals, never as a hidden process.
 */
export function Run({ cmd, label, tone }: { cmd?: string; label?: string; tone?: string }) {
  const [ran, setRan] = useState(false);
  // Not trimmed before the check: trim() would quietly drop a leading U+FEFF or
  // newline, and the rule is to refuse those visibly, not tidy them away.
  const command = typeof cmd === 'string' ? cmd : '';

  if (!command.trim()) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-md border border-[var(--danger)] px-2 py-1 text-[11px] text-[var(--danger)]">
        <Ban className="h-3 w-3" /> {'<Run />'} needs a cmd, e.g. cmd="code ."
      </span>
    );
  }

  if (!isRunnableCommand(command)) {
    return (
      <span data-run-refused="" className="inline-flex items-center gap-1.5 rounded-md border border-[var(--danger)] px-2 py-1 text-[11px] text-[var(--danger)]">
        <Ban className="h-3 w-3" /> {label && <span className="font-medium">{label}:</span>} {HIDDEN_CHARS_REFUSAL}
      </span>
    );
  }

  return (
    <Button
      variant="secondary"
      size="sm"
      type="button"
      onClick={() => { runInTerminal(command); setRan(true); }}
      title={`Runs in the workspace terminal: ${command}`}
      className="my-1 h-auto min-h-8 max-w-full flex-wrap justify-start whitespace-normal py-1.5 text-left align-middle"
    >
      {ran ? <TerminalSquare className="h-3.5 w-3.5 shrink-0 text-[var(--positive)]" /> : <Play className={`h-3.5 w-3.5 shrink-0 ${tone === 'accent' ? 'text-[var(--accent-strong)]' : ''}`} />}
      {label && <span className="font-medium">{label}</span>}
      {/* The command itself, verbatim. Never truncated with an ellipsis: a
          half-shown command is worse than none, because it still reads as
          disclosure. */}
      <code className="min-w-0 break-all rounded bg-[var(--canvas)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ink-secondary)]">
        {command.trim()}
      </code>
    </Button>
  );
}
