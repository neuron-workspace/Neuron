// In-app updates, from the same GitHub Releases everything else comes from.
//
// The `latest*.yml` files electron-builder publishes carry a sha512 per
// artifact and are the security boundary: fetched over HTTPS, and
// electron-updater refuses a download whose hash differs. That holds without
// code signing (these builds are unsigned). Signing, when it arrives, is an
// ADDITIONAL Windows publisher-name check, never a replacement for the hash.
import type { AppUpdater } from 'electron-updater';

export type UpdaterPlatform = 'win32' | 'darwin' | 'linux' | string;

export interface UpdaterContext {
  platform: UpdaterPlatform;
  /** app.isPackaged — a dev build has nothing to update. */
  packaged: boolean;
  /** True inside a Microsoft Store build, which updates through the Store. */
  windowsStore: boolean;
  /** The running version, e.g. "0.4.5" or "0.4.5-beta.1". */
  version: string;
  /** Whether the app has a real code signature (not ad-hoc). */
  signed: boolean;
}

export interface UpdaterDecision {
  check: boolean;
  /** Accept prereleases as updates. */
  allowPrerelease: boolean;
  /** Present when `check` is false, for the log. */
  reason?: string;
}

/**
 * Whether to look for an update, and what counts as one.
 *
 * Separated from the wiring so the rules can be tested without launching
 * Electron -- every one of these branches is a case where getting it wrong
 * either offers an update that cannot install or silently offers none at all.
 */
export function updatePolicy(context: UpdaterContext): UpdaterDecision {
  // Someone running a prerelease asked for prereleases; someone on a stable
  // build did not. Without this, every beta so far was invisible to the
  // updater: `checkForUpdates` skips prereleases by default, and every release
  // this project has published is one.
  const allowPrerelease = context.version.includes('-');

  if (!context.packaged) {
    return { check: false, allowPrerelease, reason: 'development build' };
  }
  if (context.windowsStore) {
    return { check: false, allowPrerelease, reason: 'Microsoft Store builds update through the Store' };
  }
  // Squirrel.Mac will not install an update into an app it cannot validate, and
  // an ad-hoc signature is not a validatable one. Checking anyway would download
  // an update, fail at the install step, and do it again on every launch.
  if (context.platform === 'darwin' && !context.signed) {
    return { check: false, allowPrerelease, reason: 'macOS updates need a Developer ID signature' };
  }
  return { check: true, allowPrerelease };
}

/**
 * Apply the policy to a real updater. Deliberately leaves `autoDownload`,
 * signature verification and the provider to electron-builder's publish config;
 * overriding them quietly changes the update channel that was tested.
 */
export function configureUpdater(updater: AppUpdater, context: UpdaterContext, log = console): UpdaterDecision {
  const decision = updatePolicy(context);
  if (!decision.check) {
    log.info?.(`Updates: not checking (${decision.reason}).`);
    return decision;
  }

  updater.allowPrerelease = decision.allowPrerelease;
  updater.on('error', (error: Error) => {
    // An update failing must never take the app down with it. A workspace is
    // open and unsaved work may be in it.
    log.error(`Updates: check failed: ${error?.message ?? error}`);
  });

  return decision;
}
