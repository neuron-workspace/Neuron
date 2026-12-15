import { ChevronDown, ChevronUp, Eye, EyeOff, Layers, Lock, LockOpen, Plus, Trash2 } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { HEADER_BUTTON } from '../database/table-kit';
import { assignLayer } from './actions';
import { boardVersion, type BoardDoc, type BoardLayer } from './model';

type Props = { doc: BoardDoc; onChange: (next: BoardDoc) => void };

export function BoardLayers({ doc, onChange }: Props) {
  const layers = doc.layers ?? [];
  const change = (layers: BoardLayer[]) => {
    const next = { ...doc, layers };
    onChange({ ...next, version: boardVersion(next) });
  };
  const add = () => change([
    { id: crypto.randomUUID(), name: 'Layer ' + (layers.length + 1), visible: true, locked: false },
    ...layers,
  ]);
  const move = (index: number, to: number) => {
    const next = layers.slice();
    [next[index], next[to]] = [next[to], next[index]];
    change(next);
  };
  const remove = (layer: BoardLayer) => {
    const ids = new Set(doc.objects.filter(o => o.layerId === layer.id).map(o => o.id));
    onChange({ ...assignLayer(doc, ids), layers: layers.filter(l => l !== layer) });
  };

  return <Popover>
    <PopoverTrigger asChild><button className={HEADER_BUTTON}><Layers size={14} /> Layers</button></PopoverTrigger>
    <PopoverContent align="end" aria-label="Board layers" className="w-[min(23rem,calc(100vw-1rem))] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-3" onKeyDown={e => e.stopPropagation()}>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Layers</h2>
        <button className={HEADER_BUTTON} disabled={layers.length >= 50} onClick={add}><Plus size={14} /> Add layer</button>
      </div>
      {!layers.length && <p className="text-xs text-[var(--ink-secondary)]">Add a layer, then use the object toolbar to move a selection to it.</p>}
      {layers.map((layer, i) => {
        const update = (patch: Partial<BoardLayer>) => change(layers.map(l => l === layer ? { ...l, ...patch } : l));
        const controls = [
          [layer.visible ? 'Hide' : 'Show', layer.visible ? Eye : EyeOff, () => update({ visible: !layer.visible })],
          [layer.locked ? 'Unlock' : 'Lock', layer.locked ? Lock : LockOpen, () => update({ locked: !layer.locked })],
          ['Move up', ChevronUp, () => move(i, i - 1), i === 0],
          ['Move down', ChevronDown, () => move(i, i + 1), i === layers.length - 1],
          ['Delete layer', Trash2, () => remove(layer)],
        ] as const;
        return <div key={layer.id} className="flex items-center border-t border-[var(--divider)] py-1">
          <input className="field min-w-0 flex-1 text-sm" key={layer.name} aria-label={'Rename ' + layer.name} maxLength={200}
            defaultValue={layer.name} onBlur={e => {
              const name = e.currentTarget.value.trim() || layer.name;
              e.currentTarget.value = name;
              if (name !== layer.name) update({ name });
            }} onKeyDown={e => {
              if (e.key === 'Escape') e.currentTarget.value = layer.name;
              if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
            }} />
          {controls.map(([label, Icon, click, disabled]) => <button key={label} className="board-button"
            aria-label={label + ' ' + layer.name} title={label} onClick={click} disabled={disabled}><Icon /></button>)}
        </div>;
      })}
      {!!layers.length && <p className="mt-2 text-xs text-[var(--ink-secondary)]">Deleting a layer keeps its objects on the board.</p>}
    </PopoverContent>
  </Popover>;
}
