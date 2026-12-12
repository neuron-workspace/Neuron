import { builtinManifestsById } from './manifests';
import { Sparkles } from 'lucide-react';
import type { PluginModule } from '../types';
import AssistantPanel from './AssistantPanel';

const aiClaude: PluginModule = {
  manifest: builtinManifestsById['ai-claude'],
  activate(host) {
    host.registerPanel({
      id: 'ai-claude.assistant',
      title: 'Claude',
      icon: Sparkles,
      render: (runtime) => (
        <AssistantPanel
          host={runtime}
          provider="anthropic"
          defaultModel="claude-opus-4-8"
          emptyHint="Ask Claude to summarize, rewrite, or expand the note you have open. Set up Claude in Settings › Connectors first."
        />
      ),
    });
  },
};

export default aiClaude;
