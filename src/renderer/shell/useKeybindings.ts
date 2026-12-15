import { useEffect, useRef, type MutableRefObject } from 'react';
import { eventToChord, type Bindings } from '../features/editor/keybindings';
import { type SplitDirection } from '../features/editor/tabs';
import { type WorkbenchLayout } from '../lib/layout';
import type { Setter } from './app-shared';

type Toggle = (fn: (v: boolean) => boolean) => void;

interface KeybindingsDeps {
  bindings: Bindings;
  layoutRef: MutableRefObject<WorkbenchLayout>;
  patchLayout: (patch: Partial<WorkbenchLayout>) => void;
  setPaletteOpen: Setter<boolean>;
  requestCreate: () => Promise<void>;
  createSurfaceFile: () => Promise<void>;
  openWebsite: () => void;
  setSidebarOpen: Toggle;
  setPanelDockOpen: Toggle;
  setBottomPanelOpen: Toggle;
  toggleTerminalRef: MutableRefObject<(() => void) | null>;
  toggleGraphOverlay: () => void;
  splitEditor: (direction: SplitDirection) => void;
}

export function useKeybindings(deps: KeybindingsDeps) {
  const { bindings, layoutRef, patchLayout, setPaletteOpen, requestCreate, createSurfaceFile, openWebsite } = deps;
  const { setSidebarOpen, setPanelDockOpen, setBottomPanelOpen, toggleTerminalRef, toggleGraphOverlay, splitEditor } = deps;
  const lastEscapeRef = useRef(0);

  // Global shortcut dispatcher, driven by the (configurable) binding map.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // Zen mode exits on a double Escape press.
      if (event.key === 'Escape' && layoutRef.current.zen) {
        const now = Date.now();
        if (now - lastEscapeRef.current < 900) { patchLayout({ zen: false }); lastEscapeRef.current = 0; return; }
        lastEscapeRef.current = now;
      }
      const chord = eventToChord(event);
      if (!chord) return;
      const match = Object.entries(bindings).find(([, c]) => c === chord);
      if (!match) return;
      event.preventDefault();
      switch (match[0]) {
        case 'palette': setPaletteOpen((open) => !open); break;
        case 'new-note': requestCreate(); break;
        case 'new-view': void createSurfaceFile(); break;
        case 'open-website': openWebsite(); break;
        case 'toggle-sidebar': setSidebarOpen((v) => !v); break;
        case 'toggle-right': setPanelDockOpen((v) => !v); break;
        case 'toggle-bottom': setBottomPanelOpen((v) => !v); break;
        case 'toggle-terminal': toggleTerminalRef.current?.(); break;
        case 'toggle-zen': patchLayout({ zen: !layoutRef.current.zen }); break;
        case 'toggle-graph': toggleGraphOverlay(); break;
        case 'toggle-fullscreen': void window.electronAPI.windowControls.toggleFullScreen(); break;
        case 'split-editor-right': splitEditor('row'); break;
      }
    };
    // Capture before terminals/editors consume the palette chord; Settings can
    // still record shortcuts in its earlier window capture listener.
    const capturePalette = (event: KeyboardEvent) => {
      if (!document.body.classList.contains('window-fullscreen') || eventToChord(event) !== bindings.palette) return;
      event.stopPropagation();
      handler(event);
    };
    document.addEventListener('keydown', capturePalette, true);
    window.addEventListener('keydown', handler);
    return () => {
      document.removeEventListener('keydown', capturePalette, true);
      window.removeEventListener('keydown', handler);
    };
  }, [bindings, requestCreate, createSurfaceFile, openWebsite, patchLayout]);
}
