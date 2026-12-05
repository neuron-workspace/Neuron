export interface WorkspaceEntries {
  /** Workspace-relative, `/`-separated. */
  files: string[];
  /** Every folder, including empty ones. */
  folders: string[];
  /** Size in bytes and modified time (epoch ms) per file, from the lstat the walk already made. */
  info: Record<string, { size: number; modified: number }>;
  /** Entries that could not be read and were left out. */
  skipped: number;
  /** The walk stopped at the limit. */
  truncated: boolean;
  /** Files with a name the kind table does not know whose first bytes are text. Filled by main, not the walk. */
  text?: string[];
}

