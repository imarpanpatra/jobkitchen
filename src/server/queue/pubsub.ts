/**
 * Asynchronous fan-out over Pub/Sub.
 *
 * A Gemini call takes seconds. Twenty of them behind one HTTP request is a
 * request that either times out or holds a Cloud Run instance hostage while it
 * waits, which is the opposite of scaling to zero. So the bulk analysis pass
 * publishes one message per posting and returns a batch id immediately; the
 * browser polls the batch while Pub/Sub delivers the work back to this same
 * service on a push subscription.
 *
 * Two decisions worth knowing:
 *
 * **Published over REST rather than with `@google-cloud/pubsub`.** Publishing is
 * one authenticated POST, and `google-auth-library` is already a dependency for
 * OIDC verification. Adding a second client library — with its own gRPC stack
 * and its own version surface — to send one JSON body would be weight the build
 * does not need.
 *
 * **The push subscription authenticates with the same OIDC path as Cloud
 * Scheduler.** Pub/Sub signs its push with a service-account OIDC token exactly
 * as Scheduler does, so `requireScheduler` already verifies it correctly given
 * the same audience and service account. That is one fewer principal to create,
 * one fewer IAM binding to get wrong, and no new middleware.
 *
 * When `PUBSUB_TOPIC` is unset — local development, or a deployment where the
 * topic was never created — `queueEnabled()` is false and callers fall back to
 * running the work synchronously. The feature degrades to the old behaviour
 * instead of failing.
 */

import { GoogleAuth } from 'google-auth-library';
import type { Task } from '../../shared/types.js';

const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/pubsub'] });

/** The payload carried on the wire. Deliberately small — ids, not documents. */
export interface TaskMessage {
  taskId: string;
  ownerId: string;
  batchId: string;
  kind: Task['kind'];
  targetId: string;
}

export function topicName(): string | null {
  const value = process.env.PUBSUB_TOPIC?.trim();
  return value ? value : null;
}

export function queueEnabled(): boolean {
  return topicName() !== null;
}

function projectId(): string | undefined {
  return process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT;
}

/** Encode one task message the way Pub/Sub expects it: base64 in `data`. */
export function encodeTaskMessage(message: TaskMessage): { data: string } {
  return { data: Buffer.from(JSON.stringify(message), 'utf8').toString('base64') };
}

/**
 * Decode a Pub/Sub push body back into a task message.
 *
 * Pure, and defensive: a push body is external input. Anything that is not a
 * well-formed message returns null so the route can acknowledge and drop it
 * rather than throwing and being redelivered forever.
 */
export function decodeTaskMessage(body: unknown): TaskMessage | null {
  if (typeof body !== 'object' || body === null) return null;

  const envelope = (body as { message?: { data?: unknown } }).message;
  if (!envelope || typeof envelope.data !== 'string') return null;

  try {
    const parsed: unknown = JSON.parse(Buffer.from(envelope.data, 'base64').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;

    const candidate = parsed as Partial<TaskMessage>;
    if (
      typeof candidate.taskId !== 'string' ||
      typeof candidate.ownerId !== 'string' ||
      typeof candidate.batchId !== 'string' ||
      typeof candidate.targetId !== 'string' ||
      candidate.kind !== 'analyse_job'
    ) {
      return null;
    }

    return {
      taskId: candidate.taskId,
      ownerId: candidate.ownerId,
      batchId: candidate.batchId,
      kind: candidate.kind,
      targetId: candidate.targetId,
    };
  } catch {
    return null;
  }
}

/**
 * Publish a batch of task messages.
 *
 * One request for the whole batch: Pub/Sub's publish endpoint takes an array,
 * and twenty round trips to queue twenty messages would reintroduce the latency
 * this exists to remove.
 */
export async function publishTasks(messages: TaskMessage[]): Promise<void> {
  const topic = topicName();
  const project = projectId();

  if (!topic) throw new Error('PUBSUB_TOPIC is not configured');
  if (!project) throw new Error('GOOGLE_CLOUD_PROJECT is not configured');
  if (messages.length === 0) return;

  const client = await auth.getClient();
  await client.request({
    url: `https://pubsub.googleapis.com/v1/projects/${project}/topics/${topic}:publish`,
    method: 'POST',
    data: { messages: messages.map(encodeTaskMessage) },
  });
}
