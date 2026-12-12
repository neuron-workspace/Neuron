import { useId, useState, type FormEvent } from 'react';
import { MessageSquare } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { HEADER_BUTTON } from '../database/table-kit';
import { MAX_BOARD_THREADS, MAX_COMMENT_LENGTH, MAX_THREAD_COMMENTS, type BoardComment, type BoardCommentThread, type BoardObject } from './model';

type Props = {
  threads: BoardCommentThread[];
  selected: BoardObject | null;
  objects: Map<string, BoardObject>;
  readOnly: boolean;
  onChange: (update: (threads: BoardCommentThread[]) => BoardCommentThread[]) => boolean;
  onShowObject: (object: BoardObject) => void;
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function CommentComposer({ label, action, submit }: { label: string; action: string; submit: (comment: BoardComment) => boolean }) {
  const [text, setText] = useState('');
  const [error, setError] = useState(false);
  const inputId = useId();
  const post = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    const saved = submit({ text: trimmed, createdAt: Date.now() });
    setError(!saved);
    if (saved) setText('');
  };
  return <form className="flex flex-col gap-1.5" onSubmit={post}>
    <label htmlFor={inputId} className="text-xs text-[var(--ink-secondary)]">{label}</label>
    <textarea id={inputId} className="field min-h-14 resize-y py-2 text-sm" rows={2} value={text} maxLength={MAX_COMMENT_LENGTH} onChange={event => setText(event.target.value)} />
    <button type="submit" className={`${HEADER_BUTTON} self-end`} disabled={!text.trim()}>{action}</button>
    {error && <p role="alert" className="text-xs">The board could not accept this change. Your draft is still here.</p>}
  </form>;
}

function labelFor(object: BoardObject) {
  return String(object.title || object.text || object.alt || object.type);
}

export function BoardComments({ threads, selected, objects, readOnly, onChange, onShowObject }: Props) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const updateThread = (id: string, update: (thread: BoardCommentThread) => BoardCommentThread) =>
    onChange(list => list.map(thread => thread.id === id ? update(thread) : thread));

  const addThread = (comment: BoardComment) => {
    const thread = { id: crypto.randomUUID(), resolved: false, ...(selected && { objectId: selected.id }), comments: [comment] };
    const saved = onChange(list => [thread, ...list]);
    if (saved) setExpanded(thread.id);
    return saved;
  };

  return <Popover>
    <PopoverTrigger asChild><button type="button" className={HEADER_BUTTON}>
      <MessageSquare size={14} aria-hidden="true" /> Comments
    </button></PopoverTrigger>
    <PopoverContent align="end" aria-label="Board comments" className="w-[min(23rem,calc(100vw-1rem))] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-3" onKeyDown={event => event.stopPropagation()}>
      <h2 className="mb-2 text-sm font-semibold">Board comments</h2>
      {!readOnly && threads.length < MAX_BOARD_THREADS && <CommentComposer label="New comment" action="Post comment" submit={addThread} />}
      {!readOnly && threads.length >= MAX_BOARD_THREADS && <p className="text-xs">Delete a thread before starting another.</p>}
      {!readOnly && selected && <p className="truncate text-xs text-[var(--ink-secondary)]">On {labelFor(selected)}</p>}
      {threads.length === 0 && <p className="mt-2 text-xs text-[var(--ink-secondary)]">No comments yet.</p>}
      {error && <p role="alert" className="mt-2 text-xs">The comment change could not be saved.</p>}
      <div className="mt-2 divide-y divide-[var(--divider)]">
        {threads.map(thread => {
          const isOpen = expanded === thread.id;
          const target = thread.objectId ? objects.get(thread.objectId) : undefined;
          const replies = thread.comments.length - 1;
          return <article key={thread.id} className="border-t border-[var(--divider)] py-2 [overflow-wrap:anywhere]">
            <button type="button" aria-expanded={isOpen} className="interactive flex w-full items-center gap-2 rounded px-1 py-1 text-left text-sm hover:bg-[var(--surface-hover)]" onClick={() => { setExpanded(isOpen ? null : thread.id); setDeleteId(null); setError(false); }}>
              <span className={isOpen ? 'flex-1 whitespace-pre-wrap' : 'flex-1 truncate'}>{thread.comments[0].text}</span>
              {(thread.resolved || replies > 0) && <span className="shrink-0 text-xs text-[var(--ink-secondary)]">{thread.resolved ? 'Resolved' : replies === 1 ? '1 reply' : `${replies} replies`}</span>}
            </button>
            {isOpen && <div className="flex flex-col gap-2 px-1">
              {target ? <button type="button" className="interactive self-start text-left text-xs underline" onClick={() => onShowObject(target)}>Show {labelFor(target)}</button> : thread.objectId && <p className="text-xs text-[var(--ink-secondary)]">Object removed</p>}
              <time className="text-xs text-[var(--ink-secondary)]" dateTime={new Date(thread.comments[0].createdAt).toISOString()}>{dateFormat.format(thread.comments[0].createdAt)}</time>
              {replies > 0 && <ol className="space-y-2">
                {thread.comments.slice(1).map((comment, index) => <li key={index} className="border-l border-[var(--divider)] pl-2">
                  <p className="whitespace-pre-wrap text-sm">{comment.text}</p>
                  <time className="text-xs text-[var(--ink-secondary)]" dateTime={new Date(comment.createdAt).toISOString()}>{dateFormat.format(comment.createdAt)}</time>
                </li>)}
              </ol>}
              {!readOnly && !thread.resolved && (thread.comments.length < MAX_THREAD_COMMENTS
                ? <CommentComposer label="Reply" action="Post reply" submit={comment => updateThread(thread.id, item => ({ ...item, comments: [...item.comments, comment] }))} />
                : <p className="text-xs">This thread has reached its reply limit.</p>)}
              {!readOnly && (deleteId === thread.id ? <div className="flex flex-wrap items-center gap-1">
                <span className="mr-auto text-xs">Delete this thread?</span>
                <button type="button" className={HEADER_BUTTON} onClick={() => setDeleteId(null)}>Cancel</button>
                <button type="button" className={HEADER_BUTTON} onClick={() => {
                  const saved = onChange(list => list.filter(item => item.id !== thread.id));
                  setDeleteId(null); setError(!saved);
                }}>Delete thread</button>
              </div> : <div className="flex flex-wrap gap-1">
                <button type="button" className={HEADER_BUTTON} onClick={() => setError(!updateThread(thread.id, item => ({ ...item, resolved: !item.resolved })))}>{thread.resolved ? 'Reopen thread' : 'Resolve thread'}</button>
                <button type="button" className={HEADER_BUTTON} onClick={() => setDeleteId(thread.id)}>Delete…</button>
              </div>)}
            </div>}
          </article>;
        })}
      </div>
    </PopoverContent>
  </Popover>;
}
