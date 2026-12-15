/**
 * Which shell a terminal starts, and with what arguments. Pure (platform, env
 * and PATH lookup passed in) so terminal-shell.test.mjs covers every platform.
 * Windows: PowerShell, not cmd, so a note's `<Run />` of `ls` works (aliases);
 * pwsh preferred, COMSPEC last resort, no arguments. macOS/Linux: `$SHELL` as a
 * login shell when it takes `-l` (else a Dock-launched app lacks Homebrew on
 * PATH); unset: `/bin/zsh` on macOS (bash is 3.2), `/bin/bash` on Linux.
 */
const LOGIN_SHELLS = new Set(['bash', 'zsh', 'fish', 'sh', 'ksh']);

export interface ShellLaunch { shell: string; args: string[] }

export function defaultShell(
  platform: string,
  env: { SHELL?: string; COMSPEC?: string },
  onPath: (candidates: string[]) => string | null,
): ShellLaunch {
  if (platform === 'win32') {
    return { shell: onPath(['pwsh.exe', 'powershell.exe']) ?? env.COMSPEC ?? 'cmd.exe', args: [] };
  }
  const shell = env.SHELL || (platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  const login = (platform === 'darwin' || platform === 'linux') && LOGIN_SHELLS.has(shell.split('/').pop() ?? '');
  return { shell, args: login ? ['-l'] : [] };
}
