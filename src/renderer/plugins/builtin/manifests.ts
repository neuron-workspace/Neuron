import type { PluginManifest } from '../types';

export const builtinManifestsById = {
  'ai-claude': {
    id: 'ai-claude',
    name: 'Claude Assistant',
    version: '1.0.0',
    author: 'Neuron',
    description: 'Chat with Anthropic Claude about the note you are editing. Calls the Claude API through the desktop app.',
    category: 'ai',
    connector: { id: 'anthropic', name: 'Claude', description: 'Anthropic Claude models, with your API key.' },
    configSchema: [
      { key: 'apiKey', label: 'Anthropic API key', type: 'password', placeholder: 'sk-ant-…', description: 'Stored in the main process. It is never readable by the app UI or by any plugin, including this one.' },
      { key: 'model', label: 'Model', type: 'text', placeholder: 'claude-opus-4-8', description: 'Optional. Defaults to claude-opus-4-8.' },
    ],
  },
  'ai-local': {
    id: 'ai-local',
    name: 'Local Model',
    version: '1.0.0',
    author: 'Neuron',
    description: 'Chat with a local model (Ollama or any OpenAI-compatible endpoint) — your notes never leave the machine.',
    category: 'ai',
    connector: { id: 'local', name: 'Local model', description: 'A model running on this machine, such as Ollama, at an endpoint you set.' },
    configSchema: [
      { key: 'endpoint', label: 'Endpoint', type: 'url', placeholder: 'http://localhost:11434/v1/chat/completions', description: 'OpenAI-compatible chat completions URL.' },
      { key: 'model', label: 'Model', type: 'text', placeholder: 'llama3', description: 'Model name served by your local runtime.' },
    ],
  },
  'daily-calendar': {
    id: 'daily-calendar',
    name: 'Daily Notes',
    version: '1.0.0',
    author: 'Neuron',
    description: 'A date-based journal: open or create a note for today and browse recent entries. A non-AI integration example.',
    category: 'integration',
  },
  'version-history': {
    id: 'version-history',
    name: 'Version history',
    version: '1.0.0',
    description:
      'Restore an earlier version of the open note. Neuron records the previous contents before every save and before any delete; the copies stay on this machine, outside your workspace.',
    category: 'editor',
  },
  'terminal': {
    id: 'terminal',
    name: 'Workspace Terminal',
    version: '2.0.0',
    author: 'Neuron',
    description: 'Full interactive shell (PTY) for workspace-aware command-line work.',
    category: 'integration',
  },
  'graph': {
    id: 'graph',
    name: 'Graph panel',
    version: '1.0.0',
    author: 'Neuron',
    description: 'The workspace graph as a panel you can dock, stack or split like any other.',
    category: 'integration',
  },
  'automations': {
    id: 'automations',
    name: 'Automations',
    version: '1.0.0',
    author: 'Neuron',
    description: 'Save and run named command sequences in the active workspace.',
    category: 'integration',
  },
  'ai-openai': {
    id: 'ai-openai',
    name: 'OpenAI Assistant',
    version: '1.0.0',
    author: 'Neuron',
    description: 'Chat with OpenAI GPT models about the note you are editing. Calls the OpenAI API through the desktop app.',
    category: 'ai',
    connector: { id: 'openai', name: 'OpenAI', description: 'OpenAI GPT models, with your API key.' },
    configSchema: [
      { key: 'apiKey', label: 'OpenAI API key', type: 'password', placeholder: 'sk-proj-…', description: 'Stored in the main process. It is never readable by the app UI or by any plugin, including this one.' },
      { key: 'model', label: 'Model', type: 'text', placeholder: 'gpt-4o', description: 'Optional. Defaults to gpt-4o.' },
    ],
  },
  'ai-gemini': {
    id: 'ai-gemini',
    name: 'Gemini Assistant',
    version: '1.0.0',
    author: 'Neuron',
    description: 'Chat with Google Gemini models about the note you are editing. Calls the Gemini API through the desktop app.',
    category: 'ai',
    connector: { id: 'google', name: 'Gemini', description: 'Google Gemini models, with your API key.' },
    configSchema: [
      { key: 'apiKey', label: 'Gemini API key', type: 'password', placeholder: 'AIzaSy…', description: 'Stored in the main process. It is never readable by the app UI or by any plugin, including this one.' },
      { key: 'model', label: 'Model', type: 'text', placeholder: 'gemini-1.5-flash', description: 'Optional. Defaults to gemini-1.5-flash.' },
    ],
  },
  'ai-openrouter': {
    id: 'ai-openrouter',
    name: 'OpenRouter Assistant',
    version: '1.0.0',
    author: 'Neuron',
    description: 'Chat with any model hosted on OpenRouter about the note you are editing.',
    category: 'ai',
    connector: { id: 'openrouter', name: 'OpenRouter', description: 'Models hosted on OpenRouter, with your API key.' },
    configSchema: [
      { key: 'apiKey', label: 'OpenRouter API key', type: 'password', placeholder: 'sk-or-…', description: 'Stored in the main process. It is never readable by the app UI or by any plugin, including this one.' },
      { key: 'model', label: 'Model', type: 'text', placeholder: 'google/gemini-2.5-flash', description: 'Optional. Defaults to google/gemini-2.5-flash.' },
    ],
  },
} satisfies Record<string, PluginManifest>;

export const builtinManifests: PluginManifest[] = Object.values(builtinManifestsById);
