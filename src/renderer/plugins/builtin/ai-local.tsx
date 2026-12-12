import { builtinManifestsById } from './manifests';
import { Cpu } from 'lucide-react';
import type { PluginModule } from '../types';
import AssistantPanel from './AssistantPanel';

const aiLocal: PluginModule = {
  manifest: builtinManifestsById['ai-local'],
  activate(host) {
    host.registerPanel({
      id: 'ai-local.assistant',
      title: 'Local',
      icon: Cpu,
      render: (runtime) => (
        <AssistantPanel
          host={runtime}
          provider="local"
          defaultModel={runtime.config.model || 'llama3'}
          emptyHint="Chat with a model running on your machine. Set its endpoint and model name in Settings › Connectors › Local model."
        />
      ),
    });
  },
};

export default aiLocal;
