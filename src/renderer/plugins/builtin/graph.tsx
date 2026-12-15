import { builtinManifestsById } from './manifests';
import { Share2 } from 'lucide-react';
import type { PluginModule } from '../types';
import GraphCanvas from '../../features/graph/GraphCanvas';

const graph: PluginModule = {
  manifest: builtinManifestsById['graph'],
  activate(host) {
    host.registerPanel({
      id: 'graph.panel',
      title: 'Graph',
      icon: Share2,
      render: (runtime) => (
        <div className="h-full">
          <GraphCanvas notesData={runtime.notesData} scope="repo" folder="" selectedNote={runtime.activeNote}
            onSelectNote={runtime.openNote} emptyHint="Links between notes appear here." />
        </div>
      ),
    });
  },
};

export default graph;
