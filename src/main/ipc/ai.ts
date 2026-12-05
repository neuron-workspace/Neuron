// ==========================================================================
// IPC — privileged network + AI (routed through main to avoid CORS and to
// keep API keys out of the renderer bundle). Used by plugins.
// ==========================================================================
import { ipcMain } from 'electron';
import { generateText } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { requestPublic } from '../public-network';
import { entryOf, readSettings, isRecord } from './context';
import { readSecret } from './settings';

interface AiMessage { role: 'user' | 'assistant'; content: string }

/** Names for the messages below; the connector ids are the provider names. */
const CONNECTOR_NAMES: Record<string, string> = { anthropic: 'Claude', openai: 'OpenAI', google: 'Gemini', openrouter: 'OpenRouter', local: 'Local model' };

/** A connector's non-secret settings (endpoint, model), saved by Settings › Connectors. */
function connectorValues(id: string): Record<string, string> {
  const all = readSettings().connectors;
  const values = all && typeof all === 'object' ? (all as Record<string, unknown>)[id] : null;
  if (!values || typeof values !== 'object') return {};
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export function registerAiIpc(): void {
  ipcMain.handle(
    'ai:complete',
    async (
      event,
      request: { provider?: unknown; model?: unknown; system?: unknown; messages?: unknown },
    ) => {
      if (!entryOf(event)) return { success: false, error: 'Not available here.' };
      if (!isRecord(request) || typeof request.provider !== 'string'
        || (request.model !== undefined && typeof request.model !== 'string')
        || (request.system !== undefined && typeof request.system !== 'string')
        || !Array.isArray(request.messages) || !request.messages.every((m) => isRecord(m)
          && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')) {
        return { success: false, error: 'Invalid AI request.' };
      }
      const provider = typeof request?.provider === 'string' ? request.provider : '';
      if (!Object.prototype.hasOwnProperty.call(CONNECTOR_NAMES, provider)) return { success: false, error: `Unknown AI provider "${provider}".` };
      const messages = Array.isArray(request.messages)
        ? request.messages.filter((m): m is AiMessage => !!m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        : [];
      if (messages.length === 0) return { success: false, error: 'Nothing to send.' };
      const system = typeof request.system === 'string' ? request.system : undefined;
      const requestedModel = typeof request.model === 'string' ? request.model : '';

      // Everything comes from the connector's own settings, never from the
      // request: a key or endpoint supplied by renderer code is not trusted.
      const values = connectorValues(provider);
      const apiKey = readSecret(provider, 'apiKey');
      const endpoint = (values.endpoint ?? '').trim();
      const configured = provider === 'local' ? endpoint.length > 0 : apiKey !== null;
      if (!configured) return { success: false, error: `${CONNECTOR_NAMES[provider]} is not set up. Set it up in Settings › Connectors.` };
      const modelName = requestedModel || values.model || '';

      try {
        let model;
        switch (provider) {
          case 'anthropic':
            model = createAnthropic({ apiKey: apiKey! })(modelName || 'claude-opus-4-8');
            break;
          case 'openai':
            model = createOpenAI({ apiKey: apiKey! })(modelName || 'gpt-4o');
            break;
          case 'google':
            model = createGoogleGenerativeAI({ apiKey: apiKey! })(modelName || 'gemini-2.0-flash');
            break;
          case 'openrouter':
            model = createOpenRouter({ apiKey: apiKey! })(modelName || 'openai/gpt-4o');
            break;
          default: {
            // A local endpoint is whatever the user is running -- Ollama, LM
            // Studio, their own box -- so the URL is theirs to set and a key is
            // usually absent. The field asks for the chat completions URL; the
            // client wants the base it hangs that path on.
            if (!/^https?:\/\//i.test(endpoint)) return { success: false, error: 'The Local model endpoint must be an http(s) URL.' };
            model = createOpenAICompatible({
              name: 'local',
              baseURL: endpoint.replace(/\/+$/, '').replace(/\/chat\/completions$/i, ''),
              apiKey: apiKey ?? 'local',
            })(modelName || 'llama3');
            break;
          }
        }

        const { text } = await generateText({
          model,
          system,
          messages,
          maxOutputTokens: 2048,
        });
        return { success: true, text };
      } catch (err: unknown) {
        // Provider errors carry request context and sometimes the key itself.
        // Surface the message only, never the object, and never the key in it.
        const message = err instanceof Error ? err.message : String(err);
        return { success: false, error: apiKey ? message.split(apiKey).join('[key]') : message };
      }
    },
  );

  ipcMain.handle(
    'plugin:net-request',
    async (_event, req: { url: string; method?: string; headers?: Record<string, string>; body?: string }) => {
      if (!entryOf(_event)) return { success: false, error: 'Not available here.' };
      if (!isRecord(req) || typeof req.url !== 'string'
        || (req.method !== undefined && typeof req.method !== 'string')
        || (req.body !== undefined && typeof req.body !== 'string')
        || (req.headers !== undefined && (!isRecord(req.headers) || !Object.values(req.headers).every((v) => typeof v === 'string')))) {
        return { success: false, error: 'Invalid network request.' };
      }
      try {
        return { success: true, ...await requestPublic(req) };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return { success: false, error: message };
      }
    },
  );
}
