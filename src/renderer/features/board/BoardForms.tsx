import { useState } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { HEADER_BUTTON } from '../database/table-kit';
import type { BoardObject } from './model';

export function BulkStickies({ add }: { add: (text: string) => boolean }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [failed, setFailed] = useState(false);
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild><button className={HEADER_BUTTON}>Stickies from text</button></PopoverTrigger>
    <PopoverContent aria-label="Stickies from text" onKeyDown={event => event.stopPropagation()}>
      <form className="flex flex-col gap-2 text-sm" onSubmit={e => {
        e.preventDefault();
        const saved = add(text);
        setFailed(!saved);
        if (saved) { setText(''); setOpen(false); }
      }}>
        <label>One sticky per line
          <textarea className="field mt-2 min-h-32 w-full py-2" value={text} maxLength={100000} onChange={e => setText(e.target.value)} />
        </label>
        {failed && <p role="alert">These notes exceed the board limits. Try fewer lines.</p>}
        <button type="submit" className={HEADER_BUTTON} disabled={!text.trim()}>Add stickies</button>
      </form>
    </PopoverContent>
  </Popover>;
}

type Geometry = Pick<BoardObject, 'x' | 'y' | 'width' | 'height'>;

export function Inspector({ object, apply }: { object: BoardObject; apply: (geometry: Geometry) => boolean }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild><button className={HEADER_BUTTON}>Inspector</button></PopoverTrigger>
    <PopoverContent aria-label="Inspector" onKeyDown={event => event.stopPropagation()}>
      <form className="grid grid-cols-2 gap-2 text-xs" onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const saved = apply({ x: Number(data.get('x')), y: Number(data.get('y')), width: Number(data.get('width')), height: Number(data.get('height')) });
        setFailed(!saved);
        if (saved) setOpen(false);
      }}>
        {(['x', 'y', 'width', 'height'] as const).map(field => <label key={field}>
          {field[0].toUpperCase()}
          <input className="field w-full tabular-nums" aria-label={field === 'width' ? 'Width' : field === 'height' ? 'Height' : field.toUpperCase()}
            name={field} type="number" required step="any" min={field === 'x' || field === 'y' ? -1000000 : 1} max={1000000} defaultValue={object[field]} />
        </label>)}
        {failed && <p role="alert" className="col-span-2">This position exceeds the board limits.</p>}
        <button className={HEADER_BUTTON + ' col-span-2'} type="submit">Apply</button>
      </form>
    </PopoverContent>
  </Popover>;
}
