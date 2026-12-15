import { builtinManifestsById } from './manifests';
import { Sparkles } from 'lucide-react';
import type { PluginModule } from '../types';
import AssistantPanel from './AssistantPanel';

const aiGemini: PluginModule = {
  manifest: builtinManifestsById['ai-gemini'],
  activate(host) {
    host.registerPanel({
      id: 'ai-gemini.assistant',
      title: 'Gemini',
      icon: Sparkles,
      render: (runtime) => (
        <AssistantPanel
          host={runtime}
          provider="google"
          defaultModel="gemini-1.5-flash"
          emptyHint="Ask Gemini to summarize, rewrite, or expand the note you have open. Set up Gemini in Settings › Connectors first."
        />
      ),
    });
  },
};

export default aiGemini;
