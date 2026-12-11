import { builtinManifestsById } from './manifests';
import { Zap } from 'lucide-react';
import type { PluginModule } from '../types';
import Automations from '../../shell/Automations';

const automations: PluginModule = {
  manifest: builtinManifestsById['automations'],
  activate(host) {
    host.registerPanel({
      id: 'automations.panel',
      title: 'Automations',
      icon: Zap,
      location: 'bottom',
      render: () => <Automations />,
    });
  },
};

export default automations;
