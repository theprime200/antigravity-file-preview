import type { FileKind } from './types.js';

export interface GeneratedFileRecord {
  path: string;
  name: string;
  kind: FileKind;
  size: number;
  mtimeMs: number;
  action: 'created' | 'updated' | 'presented';
  toolName: string;
  conversationId?: string;
  recordedAt: number;
}

export interface PaneCommand {
  id: string;
  filePath: string;
  mode?: 'auto' | 'rendered' | 'source' | 'hex';
  line?: number;
  page?: number;
  sheet?: string;
  createdAt: number;
}
