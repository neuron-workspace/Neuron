import { builtinManifestsById } from './manifests';
import { Sparkles } from 'lucide-react';
import type { PluginModule } from '../types';
import AssistantPanel from './AssistantPanel';

const aiOpenrouter: PluginModule = {
  manifest: builtinManifestsById['ai-openrouter'],
  activate(host) {
    host.registerPanel({
      id: 'ai-openrouter.assistant',
      title: 'OpenRouter',
      icon: Sparkles,
      render: (runtime) => (
        <AssistantPanel
          host={runtime}
          provider="openrouter"
          defaultModel="google/gemini-2.5-flash"
          emptyHint="Ask OpenRouter models to summarize, rewrite, or expand the note you have open. Set up OpenRouter in Settings › Connectors first."
        />
      ),
    });
  },
};

export default aiOpenrouter;
