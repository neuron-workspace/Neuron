import { builtinManifestsById } from './manifests';
import { TerminalSquare } from 'lucide-react';
import type { PluginModule } from '../types';
import { lazy, Suspense } from 'react';
const TerminalPanel = lazy(() => import('../../features/terminal/TerminalPanel'));

const terminal: PluginModule = {
  manifest: builtinManifestsById['terminal'],
  activate(host) {
    host.registerPanel({
      id: 'terminal.panel',
      title: 'Terminal',
      icon: TerminalSquare,
      location: 'bottom',
      // The panel rail's terminal. Named, so it keeps its own shell and
      // scrollback rather than sharing with a terminal a workspace layout
      // happens to declare.
      render: () => <Suspense fallback={null}><TerminalPanel /></Suspense>,
    });
  },
};

export default terminal;
