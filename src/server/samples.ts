/**
 * The bundled datasets, served to the browser.
 *
 * `data/` ships with the deployment so the live app can demonstrate the whole
 * pipeline without anyone having to find a CSV first — one click loads the
 * evaluation dataset, another loads the deliberately hostile one. Without this
 * the folder would be dead weight in the image.
 *
 * Files are read once and cached. They are a few kilobytes each and they never
 * change at runtime, so re-reading per request would be pure syscall for no
 * benefit.
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { DatasetKind } from '../shared/types.js';

export interface SampleDescriptor {
  id: string;
  kind: DatasetKind;
  filename: string;
  label: string;
  description: string;
}

export const SAMPLES: SampleDescriptor[] = [
  {
    id: 'postings',
    kind: 'job_postings',
    filename: 'job-postings.csv',
    label: 'Job postings',
    description: "12 postings in the brief's schema, including its two literal sample rows.",
  },
  {
    id: 'drafts',
    kind: 'drafts',
    filename: 'drafts.csv',
    label: 'Cover letters & follow-ups',
    description: '15 drafts across 10 postings, quoted and unquoted bodies, mixed statuses.',
  },
  {
    id: 'edge-postings',
    kind: 'job_postings',
    filename: 'edge-cases-postings.csv',
    label: 'Postings — hostile set',
    description: 'Duplicate ids, impossible dates, inverted ranges, missing fields. Every row gets a verdict.',
  },
  {
    id: 'edge-drafts',
    kind: 'drafts',
    filename: 'edge-cases-drafts.csv',
    label: 'Drafts — hostile set',
    description: 'Unresolvable jobId, unknown types, empty contents, a body ending in the word "sent".',
  },
];

/**
 * Locate `data/`.
 *
 * Resolved from this module's own path rather than from `process.cwd()`,
 * because the working directory depends on how the process was launched —
 * `npm start` from the repo root, `node dist/server/index.js` from anywhere,
 * or a buildpack entrypoint. The path from the compiled file is the one thing
 * that holds in all three.
 */
function dataDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/server/ -> repo root, and src/server/ -> repo root under tsx.
  return path.resolve(here, '../../data');
}

const cache = new Map<string, string>();

export async function loadSample(id: string): Promise<{ descriptor: SampleDescriptor; text: string } | null> {
  const descriptor = SAMPLES.find((s) => s.id === id);
  if (!descriptor) return null;

  const cached = cache.get(id);
  if (cached !== undefined) return { descriptor, text: cached };

  try {
    const text = await readFile(path.join(dataDir(), descriptor.filename), 'utf8');
    cache.set(id, text);
    return { descriptor, text };
  } catch {
    // The datasets are a demo convenience, not a dependency. A deployment that
    // shipped without them should still serve every other route.
    return null;
  }
}

export interface SampleListing extends SampleDescriptor {
  available: boolean;
  bytes: number;
}

export async function listSamples(): Promise<SampleListing[]> {
  return Promise.all(
    SAMPLES.map(async (descriptor) => {
      const loaded = await loadSample(descriptor.id);
      return {
        ...descriptor,
        available: loaded !== null,
        bytes: loaded ? Buffer.byteLength(loaded.text, 'utf8') : 0,
      };
    }),
  );
}
