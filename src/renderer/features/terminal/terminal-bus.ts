/**
 * A one-way channel from anywhere in the renderer to the terminal panel (which
 * alone holds its pty id), so a note can hand it a command.
 *
 * ponytail: module-level callbacks, not a React context: one terminal panel is
 * live at a time. If a second becomes addressable, this grows an id.
 */

type Writer = (data: string) => void;

let openPanel: (() => void) | null = null;
let write: Writer | null = null;

// Commands queue because clicking a button in a note may be what opens the
// terminal in the first place: the panel mounts, then xterm lays out, then the
// pty spawns, and only then is there anything to write to. Without the queue
// the first click of a session would silently do nothing.
const pending: string[] = [];

function flush(): void {
  if (!write) return;
  while (pending.length) write(pending.shift()!);
}

/** The workbench registers how to reveal the terminal panel. */
export function registerTerminalOpener(fn: () => void): () => void {
  openPanel = fn;
  return () => { if (openPanel === fn) openPanel = null; };
}

/** The terminal panel registers itself once its pty is live. */
export function registerTerminalWriter(fn: Writer): () => void {
  write = fn;
  flush();
  return () => { if (write === fn) write = null; };
}

/**
 * A command is one visible line: what the button shows is what the shell gets.
 * Untrusted note content is refused if it displays differently from what it
 * sends: C0 controls and DEL (U+0000-1F, U+007F), C1 controls (U+0080-9F),
 * bidi overrides/isolates/marks (U+202A-E, U+2066-9, U+200E-F, U+061C) and
 * zero-width characters (U+200B-D, U+2060, U+FEFF). Run buttons and
 * automations share this rule.
 */
const HIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩‎‏؜​-‍⁠﻿]/;

/** Shown wherever a command is refused by isRunnableCommand. */
export const HIDDEN_CHARS_REFUSAL = "This command contains hidden characters and won't run.";

export function isRunnableCommand(command: string): boolean {
  return typeof command === 'string' && command.trim().length > 0 && !HIDDEN_CHARS.test(command);
}

/** Reveal the terminal and run one command in it. */
export function runInTerminal(command: string): void {
  if (!isRunnableCommand(command)) return;
  openPanel?.();
  pending.push(command.trim() + '\r');
  flush();
}

/** Validate the whole sequence before submitting any command. */
export function runAutomationInTerminal(commands: string[]): boolean {
  if (!commands.length || !commands.every((command) => typeof command === 'string' && isRunnableCommand(command))) return false;
  for (const command of commands) runInTerminal(command);
  return true;
}
