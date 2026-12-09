import { promises as fs } from 'node:fs';
import type { Manifest } from './types.js';
import { ContextloomError } from './errors.js';
export async function loadManifest(filePath: string): Promise<Manifest> {
  const parsed: unknown = JSON.parse(await fs.readFile(filePath, 'utf8'));
  if (!isManifest(parsed)) throw new ContextloomError(`Invalid contextloom manifest: ${filePath}`, 'INVALID_MANIFEST');
  return parsed;
}

function isManifest(value: unknown): value is Manifest {
  if (typeof value !== 'object' || value === null) return false;
  const manifest = value as Record<string, unknown>;
  if (manifest.version !== 1 || typeof manifest.generatedAt !== 'string' || typeof manifest.inputRoot !== 'string' || !Array.isArray(manifest.chunks) || !Array.isArray(manifest.sources)) return false;
  if (typeof manifest.stats !== 'object' || manifest.stats === null) return false;
  const stats = manifest.stats as Record<string, unknown>;
  return ['sourceCount', 'chunkCount', 'totalBytes', 'totalTextChars'].every((key) => typeof stats[key] === 'number' && Number.isFinite(stats[key]));
}
