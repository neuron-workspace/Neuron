import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { HEADER_BUTTON } from '../database/table-kit';
import { boardVersion, type BoardDoc, type BoardTour } from './model';
import { recordStep, stepView, type BoardView } from './tour-view';

type Props = {
  doc: BoardDoc;
  save?: (next: BoardDoc) => boolean;
  viewport: RefObject<HTMLDivElement | null>;
  view: BoardView;
  show: (view: BoardView) => void;
};

// A modal leaves the canvas visible but inert, including its editing shortcuts.
function TourPlayer({ tour, viewport, view, show, exit }: Pick<Props, 'viewport' | 'view' | 'show'> & {
  tour: BoardTour; exit: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState(0);
  const step = tour.steps[index];
  const move = (delta: number) => {
    // The button at either end becomes disabled and would lose keyboard focus.
    dialog.current?.focus();
    setIndex(i => Math.min(tour.steps.length - 1, Math.max(0, i + delta)));
  };
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => { el.close(); show(view); };
  }, []);
  useLayoutEffect(() => {
    const canvas = viewport.current!;
    const position = () => show(stepView(step, canvas));
    position();
    const observer = new ResizeObserver(position);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [step]);
  return <dialog ref={dialog} aria-label="Playing tour" onCancel={exit}
    className="fixed inset-x-0 bottom-6 top-auto mx-auto w-[min(34rem,95vw)] rounded-lg border border-[var(--divider)] bg-[var(--surface)] p-3 text-sm text-[var(--ink)] shadow-lg backdrop:bg-transparent"
    onKeyDown={event => {
      event.stopPropagation();
      // Chromium may skip a dialog's cancel event on repeated Escape without a click in between.
      if (event.key === 'Escape') { event.preventDefault(); exit(); return; }
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        move(event.key === 'ArrowRight' ? 1 : -1);
      }
    }}>
    <div aria-live="polite">
      <p className="truncate font-semibold">{tour.name} · {index + 1} / {tour.steps.length}</p>
      {step.note && <p className="mt-2 max-h-[30vh] overflow-auto whitespace-pre-wrap break-words">{step.note}</p>}
    </div>
    <div className="mt-2 flex gap-2">
      <button className={HEADER_BUTTON} disabled={!index} onClick={() => move(-1)}>Previous</button>
      <button className={HEADER_BUTTON} disabled={index === tour.steps.length - 1} onClick={() => move(1)}>Next</button>
      <button className={HEADER_BUTTON} onClick={exit}>Exit tour</button>
    </div>
  </dialog>;
}

export function BoardTours({ doc, save, viewport, view, show }: Props) {
  const tours = doc.tours ?? [];
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('');
  const [note, setNote] = useState('');
  const [playing, setPlaying] = useState<BoardTour | null>(null);
  const tour = tours.find(t => t.id === selected) ?? tours[0];
  const change = (tours: BoardTour[]) => {
    const next = { ...doc, tours };
    return save?.({ ...next, version: boardVersion(next) });
  };
  const update = (patch: Partial<BoardTour>) => change(tours.map(t => t === tour ? { ...t, ...patch } : t));
  const select = (id: string) => { setSelected(id); setNote(''); };
  const add = () => {
    const id = crypto.randomUUID();
    if (change([...tours, { id, name: 'Tour ' + (tours.length + 1), steps: [] }])) select(id);
  };
  const record = () => {
    if (!viewport.current) return;
    const step = recordStep(view, viewport.current, note);
    if (update({ steps: [...tour.steps, step] })) setNote('');
  };
  return <>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild><button className={HEADER_BUTTON}>Tours</button></PopoverTrigger>
      <PopoverContent align="end" aria-label="Board tours" className="w-[min(22rem,95vw)] max-h-[var(--radix-popover-content-available-height)] overflow-auto p-3 text-sm"
        onKeyDown={e => e.stopPropagation()} onCloseAutoFocus={e => { if (playing) e.preventDefault(); }}>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="font-semibold">Tours</h2>
          {save && <button className={HEADER_BUTTON} disabled={tours.length >= 50} onClick={add}>New tour</button>}
        </div>
        {!tour ? <p>{save ? 'Create a tour to record board views and speaker notes.' : 'No saved tours.'}</p> : <>
          <select aria-label="Choose tour" className="field w-full" value={tour.id} onChange={e => select(e.target.value)}>
            {tours.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          {save && <>
            <input className="field mt-2 w-full" key={tour.id + tour.name} aria-label="Rename tour" maxLength={200} defaultValue={tour.name}
              onBlur={e => {
                const name = e.currentTarget.value.trim() || tour.name;
                e.currentTarget.value = name;
                if (name !== tour.name) update({ name });
              }} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
            <textarea className="field mt-2 w-full" aria-label="Step note" placeholder="Optional speaker note" maxLength={2000}
              value={note} onChange={e => setNote(e.target.value)} />
            <button className={HEADER_BUTTON} disabled={tour.steps.length >= 200} onClick={record}>Record current view</button>
          </>}
          <div className="mt-2 flex items-center justify-between border-t border-[var(--divider)] pt-2">
            <span>{tour.steps.length} / 200 steps</span>
            <button className={HEADER_BUTTON} disabled={!tour.steps.length} onClick={() => { setOpen(false); setPlaying(tour); }}>Play tour</button>
            {save && <button className={HEADER_BUTTON} onClick={() => { if (change(tours.filter(t => t !== tour))) select(''); }}>Delete tour</button>}
          </div>
        </>}
      </PopoverContent>
    </Popover>
    {playing && <TourPlayer tour={playing} viewport={viewport} view={view} show={show} exit={() => setPlaying(null)} />}
  </>;
}
