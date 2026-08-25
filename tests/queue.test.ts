import { afterEach, describe, expect, it } from 'vitest';
import { decodeTaskMessage, encodeTaskMessage, queueEnabled, topicName, type TaskMessage } from '../src/server/queue/pubsub.js';
import { summariseBatch } from '../src/server/store/repo.js';
import type { Task } from '../src/shared/types.js';

const MESSAGE: TaskMessage = {
  taskId: 'task_batch_1_job_1',
  ownerId: 'user_1',
  batchId: 'batch_1',
  kind: 'analyse_job',
  targetId: 'job_1',
};

/** Wrap an encoded message the way Pub/Sub wraps it on a push delivery. */
function pushBody(message: TaskMessage): unknown {
  return { message: { ...encodeTaskMessage(message), messageId: '1', publishTime: '2026-08-25T00:00:00Z' }, subscription: 's' };
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task_1',
    ownerId: 'user_1',
    batchId: 'batch_1',
    kind: 'analyse_job',
    targetId: 'job_1',
    state: 'queued',
    error: null,
    attempts: 0,
    createdAt: '2026-08-25T00:00:00.000Z',
    updatedAt: '2026-08-25T00:00:00.000Z',
    ...overrides,
  };
}

const ORIGINAL_TOPIC = process.env.PUBSUB_TOPIC;

afterEach(() => {
  if (ORIGINAL_TOPIC === undefined) delete process.env.PUBSUB_TOPIC;
  else process.env.PUBSUB_TOPIC = ORIGINAL_TOPIC;
});

describe('task message encoding', () => {
  it('round-trips through a Pub/Sub push envelope', () => {
    expect(decodeTaskMessage(pushBody(MESSAGE))).toEqual(MESSAGE);
  });

  it('base64-encodes the payload rather than sending it raw', () => {
    const { data } = encodeTaskMessage(MESSAGE);
    expect(data).not.toContain('task_');
    expect(JSON.parse(Buffer.from(data, 'base64').toString('utf8'))).toEqual(MESSAGE);
  });
});

describe('decodeTaskMessage rejects malformed input', () => {
  // A push body is external input, and anything unparseable must return null
  // so the route can acknowledge and drop it. Throwing would make Pub/Sub
  // redeliver the same broken message forever.
  it.each([
    ['null', null],
    ['a string', 'nope'],
    ['an empty object', {}],
    ['a missing data field', { message: {} }],
    ['a non-string data field', { message: { data: 42 } }],
  ])('returns null for %s', (_label, body) => {
    expect(decodeTaskMessage(body)).toBeNull();
  });

  it('returns null when the payload is not valid base64 JSON', () => {
    expect(decodeTaskMessage({ message: { data: 'bm90IGpzb24=' } })).toBeNull();
  });

  it('returns null when a required field is missing', () => {
    const { taskId: _dropped, ...incomplete } = MESSAGE;
    const data = Buffer.from(JSON.stringify(incomplete), 'utf8').toString('base64');
    expect(decodeTaskMessage({ message: { data } })).toBeNull();
  });

  it('returns null for an unknown task kind', () => {
    const data = Buffer.from(JSON.stringify({ ...MESSAGE, kind: 'delete_everything' }), 'utf8').toString('base64');
    expect(decodeTaskMessage({ message: { data } })).toBeNull();
  });
});

describe('queue configuration', () => {
  it('is disabled when no topic is configured, so callers fall back to sync', () => {
    delete process.env.PUBSUB_TOPIC;
    expect(queueEnabled()).toBe(false);
    expect(topicName()).toBeNull();
  });

  it('treats a blank topic as unconfigured rather than as a topic named ""', () => {
    process.env.PUBSUB_TOPIC = '   ';
    expect(queueEnabled()).toBe(false);
  });

  it('is enabled once a topic is set', () => {
    process.env.PUBSUB_TOPIC = 'jobkitchen-tasks';
    expect(queueEnabled()).toBe(true);
    expect(topicName()).toBe('jobkitchen-tasks');
  });
});

describe('summariseBatch', () => {
  it('counts each state', () => {
    const summary = summariseBatch('batch_1', [
      task({ id: 't1', state: 'done' }),
      task({ id: 't2', state: 'failed' }),
      task({ id: 't3', state: 'queued' }),
      task({ id: 't4', state: 'running' }),
    ]);

    expect(summary).toMatchObject({ total: 4, done: 1, failed: 1, queued: 1, running: 1 });
  });

  it('is incomplete while anything is still queued or running', () => {
    expect(summariseBatch('b', [task({ state: 'done' }), task({ id: 't2', state: 'queued' })]).complete).toBe(false);
    expect(summariseBatch('b', [task({ state: 'done' }), task({ id: 't2', state: 'running' })]).complete).toBe(false);
  });

  it('is complete when every task has settled, failures included', () => {
    // A batch where everything failed is finished, not still running.
    expect(summariseBatch('b', [task({ state: 'done' }), task({ id: 't2', state: 'failed' })]).complete).toBe(true);
  });

  it('is not complete for an empty batch', () => {
    // Nothing to report on yet - "complete" here would read as "all done".
    expect(summariseBatch('b', []).complete).toBe(false);
  });
});
