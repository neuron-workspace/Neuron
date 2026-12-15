import { useEffect, useState, type FormEvent } from 'react';
import { Timer } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { HEADER_BUTTON, TOOL_FIELD_BASE } from '../database/table-kit';

function clockText(milliseconds: number) {
  const seconds = Math.ceil(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function BoardTimer() {
  const [minutes, setMinutes] = useState('5');
  const [seconds, setSeconds] = useState('0');
  const [remaining, setRemaining] = useState<number | null>(null);
  const [deadline, setDeadline] = useState<number | null>(null);
  const running = deadline !== null;
  const duration = (Number(minutes) * 60 + Number(seconds)) * 1000;

  useEffect(() => {
    if (deadline === null) return;
    const tick = () => {
      const left = Math.max(0, deadline - Date.now());
      setRemaining(left);
      if (left === 0) setDeadline(null);
    };
    const interval = window.setInterval(tick, 200);
    return () => window.clearInterval(interval);
  }, [deadline]);

  const start = (event: FormEvent) => {
    event.preventDefault();
    if (duration <= 0) return;
    setRemaining(duration);
    setDeadline(Date.now() + duration);
  };
  const pause = () => {
    if (deadline === null) return;
    setRemaining(Math.max(0, deadline - Date.now()));
    setDeadline(null);
  };
  const resume = () => {
    if (remaining) setDeadline(Date.now() + remaining);
  };
  const reset = () => {
    setDeadline(null);
    setRemaining(null);
  };

  return <Popover>
    <PopoverTrigger asChild><button type="button" aria-label="Timer" className={`${HEADER_BUTTON} tabular-nums`}>
      <Timer size={14} aria-hidden="true" /> <span>Timer{remaining === null ? '' : remaining === 0 ? ' finished' : ` ${clockText(remaining)}`}</span>
    </button></PopoverTrigger>
    <span className="sr-only" role="status">{remaining === 0 ? 'Board timer finished.' : ''}</span>
    <PopoverContent align="end" aria-label="Board timer" className="w-[min(15rem,calc(100vw-1rem))] p-3" onKeyDown={event => event.stopPropagation()}>
      <h2 className="mb-2 text-sm font-semibold">Board timer</h2>
      {remaining === null ? <form className="flex items-end gap-2" onSubmit={start}>
        <label className="min-w-0 flex-1 text-xs">Minutes<input type="number" min={0} max={999} step={1} className={`${TOOL_FIELD_BASE} mt-1 tabular-nums`} value={minutes} onChange={event => setMinutes(event.target.value)} /></label>
        <label className="min-w-0 flex-1 text-xs">Seconds<input type="number" min={0} max={59} step={1} className={`${TOOL_FIELD_BASE} mt-1 tabular-nums`} value={seconds} onChange={event => setSeconds(event.target.value)} /></label>
        <button type="submit" className={HEADER_BUTTON} disabled={duration <= 0}>Start</button>
      </form> : <>
        <p role="timer" aria-label="Time remaining" className="mb-2 text-2xl font-semibold tabular-nums">{clockText(remaining)}</p>
        <div className="flex gap-1">
          {running ? <button type="button" className={HEADER_BUTTON} onClick={pause}>Pause</button> : remaining > 0 && <button type="button" className={HEADER_BUTTON} onClick={resume}>Resume</button>}
          <button type="button" className={HEADER_BUTTON} onClick={reset}>Reset</button>
        </div>
      </>}
    </PopoverContent>
  </Popover>;
}
