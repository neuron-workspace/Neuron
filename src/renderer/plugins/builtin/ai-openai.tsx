import { builtinManifestsById } from './manifests';
import { Sparkles } from 'lucide-react';
import type { PluginModule } from '../types';
import AssistantPanel from './AssistantPanel';

const aiOpenai: PluginModule = {
  manifest: builtinManifestsById['ai-openai'],
  activate(host) {
    host.registerPanel({
      id: 'ai-openai.assistant',
      title: 'OpenAI',
      icon: Sparkles,
      render: (runtime) => (
        <AssistantPanel
          host={runtime}
          provider="openai"
          defaultModel="gpt-4o"
          emptyHint="Ask OpenAI to summarize, rewrite, or expand the note you have open. Set up OpenAI in Settings › Connectors first."
        />
      ),
    });
  },
};

export default aiOpenai;
