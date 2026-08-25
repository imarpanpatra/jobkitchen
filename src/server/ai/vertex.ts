/**
 * Vertex AI access, with two things that a plain SDK call does not give you.
 *
 * **Model resolution.** The model id is not hardcoded. It comes from
 * GEMINI_MODEL, and if that model is unavailable in the sandbox's region the
 * client walks a fallback chain and remembers what worked. A build that dies
 * on a 404 for a model name that shipped after the image was built is a
 * self-inflicted outage, and this is a temporary sandbox — the region's model
 * catalogue is not something to assume.
 *
 * **Metered calls.** Every generation returns its token counts and a costed
 * figure alongside the text. The show scores a round on ROI and cost-to-scale;
 * a number that was actually measured beats an architecture diagram.
 */

import { GoogleGenAI } from '@google/genai';

export interface UsageCost {
  model: string;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  latencyMs: number;
}

export interface GenerateResult<T = string> {
  value: T;
  usage: UsageCost;
}

/**
 * USD per million tokens. Override with GEMINI_PRICE_INPUT / GEMINI_PRICE_OUTPUT
 * rather than editing this table — published prices change, and a stale
 * constant that still renders confidently on a dashboard is worse than no
 * number at all.
 */
const PRICE_PER_MTOK: Record<string, { input: number; output: number }> = {
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'gemini-2.5-pro': { input: 1.25, output: 10 },
};

const DEFAULT_PRICE = { input: 0.3, output: 2.5 };

/**
 * Tried in order. The env value goes first; the rest are long-lived GA ids
 * chosen so that at least one resolves in any region that has Vertex at all.
 */
function candidateModels(): string[] {
  const configured = process.env.GEMINI_MODEL?.trim();
  const chain = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'];
  return configured ? [configured, ...chain.filter((m) => m !== configured)] : chain;
}

let client: GoogleGenAI | null = null;
let resolvedModel: string | null = null;

function getClient(): GoogleGenAI {
  if (client) return client;

  const project = process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT;
  if (!project) {
    throw new AiUnavailableError('GOOGLE_CLOUD_PROJECT is not set; Vertex AI needs a project id');
  }

  client = new GoogleGenAI({
    vertexai: true,
    project,
    location: process.env.GOOGLE_CLOUD_LOCATION ?? 'us-central1',
  });

  return client;
}

export class AiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiUnavailableError';
  }
}

export function priceFor(model: string): { input: number; output: number } {
  const envIn = Number(process.env.GEMINI_PRICE_INPUT);
  const envOut = Number(process.env.GEMINI_PRICE_OUTPUT);
  if (Number.isFinite(envIn) && Number.isFinite(envOut) && envIn > 0 && envOut > 0) {
    return { input: envIn, output: envOut };
  }
  // Match on prefix so a dated suffix (…-001) still prices correctly.
  const key = Object.keys(PRICE_PER_MTOK).find((k) => model.startsWith(k));
  return key ? PRICE_PER_MTOK[key] : DEFAULT_PRICE;
}

export function costOf(model: string, promptTokens: number, outputTokens: number): number {
  const price = priceFor(model);
  return (promptTokens / 1_000_000) * price.input + (outputTokens / 1_000_000) * price.output;
}

export interface GenerateOptions {
  prompt: string;
  system?: string;
  /** When set, the model is asked for JSON matching this schema. */
  responseSchema?: Record<string, unknown>;
  temperature?: number;
  maxOutputTokens?: number;
}

/** True when the failure is "this model is not here", not "the call was bad". */
function looksLikeMissingModel(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /not found|NOT_FOUND|404|is not supported|does not exist|was not found/i.test(message);
}

export async function generate(options: GenerateOptions): Promise<GenerateResult<string>> {
  const ai = getClient();
  const models = resolvedModel ? [resolvedModel] : candidateModels();

  let lastError: unknown = null;

  for (const model of models) {
    const startedAt = Date.now();
    try {
      const response = await ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: options.prompt }] }],
        config: {
          ...(options.system ? { systemInstruction: options.system } : {}),
          temperature: options.temperature ?? 0.6,
          maxOutputTokens: options.maxOutputTokens ?? 2048,
          ...(options.responseSchema
            ? { responseMimeType: 'application/json', responseSchema: options.responseSchema }
            : {}),
        },
      });

      const latencyMs = Date.now() - startedAt;
      const meta = response.usageMetadata;
      const promptTokens = meta?.promptTokenCount ?? 0;
      const outputTokens = meta?.candidatesTokenCount ?? 0;
      const totalTokens = meta?.totalTokenCount ?? promptTokens + outputTokens;

      const text = response.text ?? '';
      if (text.trim() === '') {
        throw new AiUnavailableError(`${model} returned an empty response`);
      }

      resolvedModel = model;

      return {
        value: text,
        usage: {
          model,
          promptTokens,
          outputTokens,
          totalTokens,
          costUsd: costOf(model, promptTokens, outputTokens),
          latencyMs,
        },
      };
    } catch (error) {
      lastError = error;
      if (!looksLikeMissingModel(error)) throw error;
      // Otherwise try the next candidate.
    }
  }

  throw new AiUnavailableError(
    `no usable Gemini model in ${process.env.GOOGLE_CLOUD_LOCATION ?? 'us-central1'} ` +
      `(tried ${models.join(', ')}): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/** Generate and parse JSON, with the raw text preserved when parsing fails. */
export async function generateJson<T>(options: GenerateOptions): Promise<GenerateResult<T>> {
  const result = await generate(options);
  const cleaned = result.value
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');

  try {
    return { value: JSON.parse(cleaned) as T, usage: result.usage };
  } catch {
    throw new AiUnavailableError(`model returned unparseable JSON: ${cleaned.slice(0, 200)}`);
  }
}

/** Which model the process actually settled on, for the health endpoint. */
export function activeModel(): string | null {
  return resolvedModel;
}

export function resetClient(): void {
  client = null;
  resolvedModel = null;
}
