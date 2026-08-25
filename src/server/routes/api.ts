/**
 * The HTTP surface.
 *
 * Kept in one router because the app has one resource graph and splitting it
 * across six files would cost more navigation than it saves. Handlers stay
 * thin: parse the request, call a service, shape the response. Anything with
 * a decision in it lives in ingest/, ai/, nudges/ or domain/ where it can be
 * tested without a socket.
 */

import { Router, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { Application, ApplicationStatus, Draft, DraftType, JobPosting, JobPostingView, NudgeState, Task, UserProfile } from '../../shared/types.js';
import { ingest, type IngestInput } from '../ingest/ingest-service.js';
import { analyseJobPosting, generateDraft } from '../ai/generate.js';
import { AiUnavailableError, activeModel } from '../ai/vertex.js';
import { applyTransition, IllegalTransitionError, isStatus } from '../domain/status.js';
import { scoreMatch } from '../domain/match.js';
import { buildInsights } from '../domain/insights.js';
import { decodeTaskMessage, publishTasks, queueEnabled } from '../queue/pubsub.js';
import { sweepOwner } from '../nudges/runner.js';
import { RULES } from '../nudges/rules.js';
import { requireUser, uidOf, devBypassEnabled, type AuthedRequest } from '../middleware/auth.js';
import { requireScheduler } from '../middleware/scheduler-auth.js';
import * as repo from '../store/repo.js';
import { docIdFor } from '../store/firestore.js';
import { listSamples, loadSample } from '../samples.js';

export const api = Router();

/** Express 5 types params loosely; collapse to the single string we declared. */
function param(req: AuthedRequest, name: string): string {
  const value = (req.params as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? (value[0] ?? '') : String(value ?? '');
}

/** Wrap an async handler so a rejected promise becomes a 500, not a hang. */
function handle(fn: (req: AuthedRequest, res: Response) => Promise<void>) {
  return async (req: AuthedRequest, res: Response): Promise<void> => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof IllegalTransitionError) {
        res.status(409).json({ error: 'illegal_transition', message: error.message, from: error.from, to: error.to });
        return;
      }
      if (error instanceof AiUnavailableError) {
        res.status(503).json({ error: 'ai_unavailable', message: error.message });
        return;
      }
      console.error(JSON.stringify({ severity: 'ERROR', message: error instanceof Error ? error.message : String(error), path: req.path }));
      res.status(500).json({ error: 'internal', message: error instanceof Error ? error.message : 'unexpected failure' });
    }
  };
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

/**
 * Health, and the client's Identity Platform config.
 *
 * The web bundle reads its Firebase config from here rather than from baked-in
 * VITE_ vars, so retargeting the tenant is an env-var change on the Cloud Run
 * service instead of a rebuild. These three values are public client
 * identifiers, not secrets.
 */
api.get('/health', (_req, res) => {
  const apiKey = process.env.FIREBASE_API_KEY;
  const authDomain = process.env.FIREBASE_AUTH_DOMAIN;
  const projectId = process.env.FIREBASE_PROJECT_ID ?? process.env.GOOGLE_CLOUD_PROJECT;

  res.json({
    ok: true,
    service: 'jobkitchen',
    project: process.env.GOOGLE_CLOUD_PROJECT ?? null,
    region: process.env.GOOGLE_CLOUD_LOCATION ?? 'us-central1',
    model: activeModel(),
    authBypass: devBypassEnabled(),
    firebase: apiKey && authDomain && projectId ? { apiKey, authDomain, projectId } : null,
    time: new Date().toISOString(),
  });
});

// ---------------------------------------------------------------------------
// Bundled datasets
// ---------------------------------------------------------------------------

// Public on purpose: these are four sample CSVs shipped with the source, and
// requiring a token to read them would only make the live demo harder to reach.

api.get(
  '/samples',
  handle(async (_req, res) => {
    res.json(await listSamples());
  }),
);

api.get(
  '/samples/:id',
  handle(async (req, res) => {
    const loaded = await loadSample(param(req, 'id'));
    if (!loaded) {
      res.status(404).json({ error: 'not_found', message: 'no such sample dataset' });
      return;
    }
    res.json({ ...loaded.descriptor, text: loaded.text });
  }),
);

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

api.get(
  '/profile',
  requireUser,
  handle(async (req, res) => {
    res.json(await repo.getProfile(uidOf(req), req.userEmail ?? ''));
  }),
);

api.put(
  '/profile',
  requireUser,
  handle(async (req, res) => {
    const body = req.body as Partial<UserProfile>;
    const profile: UserProfile = {
      ownerId: uidOf(req),
      email: req.userEmail ?? body.email ?? '',
      fullName: String(body.fullName ?? '').slice(0, 120),
      headline: String(body.headline ?? '').slice(0, 200),
      yearsExperience: Number.isFinite(Number(body.yearsExperience)) ? Number(body.yearsExperience) : null,
      skills: Array.isArray(body.skills) ? body.skills.map(String).slice(0, 40) : [],
      background: String(body.background ?? '').slice(0, 4000),
      updatedAt: new Date().toISOString(),
    };
    await repo.putProfile(profile);
    res.json(profile);
  }),
);

// ---------------------------------------------------------------------------
// Ingest - the evaluation entry point
// ---------------------------------------------------------------------------

/**
 * Accepts one or both datasets in a single call.
 *
 * Body: { dryRun?: boolean, datasets: [{ kind, text, filename? }] }
 *
 * `dryRun` runs the full parse and reference resolution and writes nothing, so
 * a dataset can be validated before it touches storage.
 */
api.post(
  '/ingest',
  requireUser,
  handle(async (req, res) => {
    const body = req.body as { dryRun?: boolean; datasets?: IngestInput[] };
    const datasets = Array.isArray(body.datasets) ? body.datasets : [];

    if (datasets.length === 0) {
      res.status(400).json({
        error: 'no_datasets',
        message: 'Send { datasets: [{ kind: "job_postings" | "drafts", text: "<file contents>" }] }.',
      });
      return;
    }

    for (const dataset of datasets) {
      if (dataset.kind !== 'job_postings' && dataset.kind !== 'drafts') {
        res.status(400).json({ error: 'bad_kind', message: `unknown dataset kind "${dataset.kind}"` });
        return;
      }
      if (typeof dataset.text !== 'string' || dataset.text.trim() === '') {
        res.status(400).json({ error: 'empty_dataset', message: `dataset "${dataset.kind}" carried no text` });
        return;
      }
    }

    const report = await ingest(datasets, { ownerId: uidOf(req), dryRun: body.dryRun === true });
    res.json(report);
  }),
);

// ---------------------------------------------------------------------------
// Job postings
// ---------------------------------------------------------------------------

api.get(
  '/jobs',
  requireUser,
  handle(async (req, res) => {
    const ownerId = uidOf(req);
    const [jobs, profile] = await Promise.all([
      repo.listJobs(ownerId),
      repo.getProfile(ownerId, req.userEmail ?? ''),
    ]);
    jobs.sort((a, b) => (a.openTo ?? '9999').localeCompare(b.openTo ?? '9999'));

    // The match is computed per request rather than stored: it depends on the
    // profile, so caching it would go stale the moment a skill was added.
    const view: JobPostingView[] = jobs.map((job) => ({ ...job, match: scoreMatch(job.analysis, profile) }));
    res.json(view);
  }),
);

/**
 * Historical outcome analysis: what is converting, and what to do next.
 *
 * Everything here is derived - no model call, no stored report - so it is
 * always consistent with the current corpus and costs nothing to refresh.
 */
api.get(
  '/insights',
  requireUser,
  handle(async (req, res) => {
    const ownerId = uidOf(req);
    const [jobs, applications, drafts, profile] = await Promise.all([
      repo.listJobs(ownerId),
      repo.listApplications(ownerId),
      repo.listDrafts(ownerId),
      repo.getProfile(ownerId, req.userEmail ?? ''),
    ]);

    const matches = jobs.filter((job) => job.analysis).map((job) => scoreMatch(job.analysis, profile));
    res.json(buildInsights({ applications, jobs, drafts, matches }));
  }),
);

/** Run the Gemini analysis pass over one posting and cache the result. */
api.post(
  '/jobs/:id/analyse',
  requireUser,
  handle(async (req, res) => {
    const ownerId = uidOf(req);
    const job = await repo.getJob(ownerId, param(req, 'id'));
    if (!job) {
      res.status(404).json({ error: 'not_found', message: 'no such posting' });
      return;
    }

    const force = req.query.force === '1';
    if (job.analysis && !force) {
      res.json({ job, cached: true });
      return;
    }

    const { analysis, usage } = await analyseJobPosting(job);
    const updated: JobPosting = { ...job, analysis, updatedAt: new Date().toISOString() };
    await repo.putJob(updated);
    await repo.recordUsage({ ownerId, operation: 'analyse_job', ...usage, at: new Date().toISOString() });

    res.json({ job: updated, cached: false, usage });
  }),
);

/**
 * Analyse every posting that has not been analysed yet.
 *
 * Bounded concurrency: Vertex rate-limits, and firing 200 requests at once
 * turns a slow pass into a failed one.
 */
api.post(
  '/jobs/analyse-all',
  requireUser,
  handle(async (req, res) => {
    const ownerId = uidOf(req);
    const jobs = (await repo.listJobs(ownerId)).filter((j) => !j.analysis);
    const limit = Math.min(Number(req.query.limit ?? 25) || 25, 50);
    const queue = jobs.slice(0, limit);

    // Preferred path: hand the work to Pub/Sub and return immediately, so a
    // twenty-posting pass is not twenty model calls inside one HTTP request.
    // `?sync=1` forces the inline path, which is also the automatic fallback
    // when no topic is configured - the feature degrades rather than failing.
    if (queueEnabled() && req.query.sync !== '1' && queue.length > 0) {
      const batchId = `batch_${randomUUID()}`;
      const now = new Date().toISOString();

      const tasks: Task[] = queue.map((job) => ({
        // Deterministic in the batch: a Pub/Sub redelivery updates this
        // document instead of creating a second one.
        id: `task_${batchId}_${job.id}`,
        ownerId,
        batchId,
        kind: 'analyse_job',
        targetId: job.id,
        state: 'queued',
        error: null,
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      }));

      // Records first, then publish. The reverse order allows a message to
      // arrive before the task it refers to exists.
      await Promise.all(tasks.map((task) => repo.putTask(task)));

      try {
        await publishTasks(
          tasks.map((task) => ({
            taskId: task.id,
            ownerId: task.ownerId,
            batchId: task.batchId,
            kind: task.kind,
            targetId: task.targetId,
          })),
        );
      } catch (error) {
        // The task documents already exist. If the publish failed there is
        // nothing to deliver them, so they would sit at 'queued' forever and
        // the batch would never complete. Mark them failed with the reason
        // rather than leaving a batch that hangs with no explanation.
        const reason = error instanceof Error ? error.message : 'could not publish to Pub/Sub';
        const failedAt = new Date().toISOString();
        await Promise.all(
          tasks.map((task) => repo.putTask({ ...task, state: 'failed', error: reason, updatedAt: failedAt })),
        );
        console.error(JSON.stringify({ severity: 'ERROR', message: 'publish failed', batchId, reason }));
        res.status(503).json({ error: 'queue_unavailable', message: `${reason}. Retry with ?sync=1 to run inline.` });
        return;
      }

      res.status(202).json({
        mode: 'async',
        batchId,
        queued: tasks.length,
        remaining: Math.max(0, jobs.length - queue.length),
      });
      return;
    }

    const CONCURRENCY = 4;
    let analysed = 0;
    let failed = 0;
    let costUsd = 0;

    for (let i = 0; i < queue.length; i += CONCURRENCY) {
      const batch = queue.slice(i, i + CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map(async (job) => {
          const { analysis, usage } = await analyseJobPosting(job);
          await repo.putJob({ ...job, analysis, updatedAt: new Date().toISOString() });
          await repo.recordUsage({ ownerId, operation: 'analyse_job', ...usage, at: new Date().toISOString() });
          return usage.costUsd;
        }),
      );
      for (const result of results) {
        if (result.status === 'fulfilled') {
          analysed += 1;
          costUsd += result.value;
        } else {
          failed += 1;
        }
      }
    }

    res.json({ mode: 'sync', analysed, failed, remaining: Math.max(0, jobs.length - queue.length), costUsd });
  }),
);

/** Progress of one async batch, for the browser to poll. */
api.get(
  '/batches/:id',
  requireUser,
  handle(async (req, res) => {
    const ownerId = uidOf(req);
    const batchId = param(req, 'id');
    const tasks = await repo.listTasksInBatch(ownerId, batchId);

    if (tasks.length === 0) {
      res.status(404).json({ error: 'not_found', message: 'no such batch' });
      return;
    }

    res.json({
      ...repo.summariseBatch(batchId, tasks),
      failures: tasks.filter((t) => t.state === 'failed').map((t) => ({ targetId: t.targetId, error: t.error })),
    });
  }),
);

// ---------------------------------------------------------------------------
// Applications
// ---------------------------------------------------------------------------

api.get(
  '/applications',
  requireUser,
  handle(async (req, res) => {
    const apps = await repo.listApplications(uidOf(req));
    apps.sort((a, b) => Date.parse(b.appliedAt) - Date.parse(a.appliedAt));
    res.json(apps);
  }),
);

api.post(
  '/applications',
  requireUser,
  handle(async (req, res) => {
    const ownerId = uidOf(req);
    const body = req.body as Partial<Application> & { jobId?: string | null };

    let company = String(body.company ?? '').trim();
    let role = String(body.role ?? '').trim();
    let jobId: string | null = body.jobId ? String(body.jobId) : null;

    // Creating from a posting: inherit whatever the analysis already knows so
    // the user is not asked to retype what the pipeline extracted.
    if (jobId) {
      const job = await repo.getJob(ownerId, jobId);
      if (!job) {
        res.status(400).json({ error: 'bad_job', message: 'no such posting for this account' });
        return;
      }
      if (!role) role = job.analysis?.role ?? job.description.split(/[-,]/)[0].trim();
      if (!company) company = job.analysis?.company ?? '';
    }

    if (!role) {
      res.status(400).json({ error: 'missing_role', message: 'an application needs at least a role' });
      return;
    }

    const now = new Date().toISOString();
    const appliedAt = typeof body.appliedAt === 'string' && body.appliedAt ? body.appliedAt : now;
    const id = jobId ? docIdFor(ownerId, 'application', jobId) : `application_${randomUUID()}`;

    const application: Application = {
      id,
      ownerId,
      jobId,
      company: company || 'Unknown',
      role,
      appliedAt,
      status: 'Applied',
      transitions: [{ from: null, to: 'Applied', at: appliedAt, by: 'user' }],
      lastContactAt: null,
      notes: typeof body.notes === 'string' ? body.notes : null,
      createdAt: now,
      updatedAt: now,
    };

    await repo.putApplication(application);
    res.status(201).json(application);
  }),
);

api.patch(
  '/applications/:id',
  requireUser,
  handle(async (req, res) => {
    const ownerId = uidOf(req);
    const existing = await repo.getApplication(ownerId, param(req, 'id'));
    if (!existing) {
      res.status(404).json({ error: 'not_found', message: 'no such application' });
      return;
    }

    const body = req.body as { status?: unknown; note?: string; notes?: string; lastContactAt?: string };
    let application = existing;

    if (body.status !== undefined) {
      if (!isStatus(body.status)) {
        res.status(400).json({ error: 'bad_status', message: `"${String(body.status)}" is not one of Applied, Interview, Offer, Reject` });
        return;
      }
      // Throws IllegalTransitionError, which handle() turns into a 409 with the
      // reason attached - the UI shows that sentence verbatim.
      application = applyTransition(application, body.status as ApplicationStatus, { note: body.note }).application;
    }

    if (typeof body.notes === 'string') application = { ...application, notes: body.notes };
    if (typeof body.lastContactAt === 'string') application = { ...application, lastContactAt: body.lastContactAt };

    application = { ...application, updatedAt: new Date().toISOString() };
    await repo.putApplication(application);
    res.json(application);
  }),
);

api.delete(
  '/applications/:id',
  requireUser,
  handle(async (req, res) => {
    const removed = await repo.deleteApplication(uidOf(req), param(req, 'id'));
    res.status(removed ? 204 : 404).end();
  }),
);

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

api.get(
  '/drafts',
  requireUser,
  handle(async (req, res) => {
    const drafts = await repo.listDrafts(uidOf(req));
    drafts.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    res.json(drafts);
  }),
);

/**
 * Generate a cover letter or a follow-up email.
 *
 * The response carries the exemplars that informed it, so the UI can show
 * *which* past letters shaped this one instead of asserting that history was
 * "taken into account".
 */
api.post(
  '/drafts/generate',
  requireUser,
  handle(async (req, res) => {
    const ownerId = uidOf(req);
    const body = req.body as { type?: DraftType; jobId?: string | null; applicationId?: string | null };

    const type: DraftType = body.type === 'follow_up_email' ? 'follow_up_email' : 'cover_letter';

    const [jobs, applications, drafts, profile] = await Promise.all([
      repo.listJobs(ownerId),
      repo.listApplications(ownerId),
      repo.listDrafts(ownerId),
      repo.getProfile(ownerId, req.userEmail ?? ''),
    ]);

    const application = body.applicationId ? (applications.find((a) => a.id === body.applicationId) ?? null) : null;
    const jobId = body.jobId ?? application?.jobId ?? null;
    const posting = jobId ? (jobs.find((j) => j.id === jobId) ?? null) : null;

    if (!posting && !application) {
      res.status(400).json({ error: 'no_target', message: 'pass a jobId or an applicationId to write about' });
      return;
    }

    const result = await generateDraft({
      type,
      posting,
      application,
      profile,
      corpus: { drafts, applications, jobs },
    });

    const now = new Date().toISOString();
    const draft: Draft = {
      id: `draft_${randomUUID()}`,
      ownerId,
      sourceId: null,
      jobId: posting?.id ?? null,
      applicationId: application?.id ?? null,
      type,
      contents: result.contents,
      status: 'draft',
      generation: {
        model: result.usage.model,
        promptTokens: result.usage.promptTokens,
        outputTokens: result.usage.outputTokens,
        totalTokens: result.usage.totalTokens,
        costUsd: result.usage.costUsd,
        latencyMs: result.usage.latencyMs,
        exemplars: result.exemplars.map(({ draftId, sourceId, reason, score, outcome }) => ({ draftId, sourceId, reason, score, outcome })),
        generatedAt: now,
      },
      contentHash: '',
      createdAt: now,
      updatedAt: now,
    };

    await repo.putDraft(draft);
    await repo.recordUsage({ ownerId, operation: `generate_${type}`, ...result.usage, at: now });

    res.status(201).json(draft);
  }),
);

api.patch(
  '/drafts/:id',
  requireUser,
  handle(async (req, res) => {
    const ownerId = uidOf(req);
    const draft = await repo.getDraft(ownerId, param(req, 'id'));
    if (!draft) {
      res.status(404).json({ error: 'not_found', message: 'no such draft' });
      return;
    }

    const body = req.body as { status?: string; contents?: string };
    const now = new Date().toISOString();
    let updated: Draft = { ...draft, updatedAt: now };

    if (typeof body.contents === 'string') updated = { ...updated, contents: body.contents };

    if (body.status === 'sent' || body.status === 'draft') {
      updated = { ...updated, status: body.status };

      // Marking a letter sent is the event the follow-up rules key off. Record
      // it on the application too, or the nudge engine keeps counting from the
      // application date and fires a reminder for something already done.
      if (body.status === 'sent' && updated.applicationId) {
        const application = await repo.getApplication(ownerId, updated.applicationId);
        if (application) {
          await repo.putApplication({ ...application, lastContactAt: now, updatedAt: now });
        }
      }
    }

    await repo.putDraft(updated);
    res.json(updated);
  }),
);

// ---------------------------------------------------------------------------
// Nudges
// ---------------------------------------------------------------------------

api.get(
  '/nudges',
  requireUser,
  handle(async (req, res) => {
    const state = req.query.state;
    const nudges = await repo.listNudges(uidOf(req), state === 'pending' || state === 'done' || state === 'dismissed' ? state : undefined);
    res.json(nudges);
  }),
);

api.get('/nudges/rules', (_req, res) => {
  res.json(RULES.map((rule) => ({ id: rule.id, describe: rule.describe })));
});

/** Run this account's sweep now. Same code path Cloud Scheduler drives. */
api.post(
  '/nudges/run',
  requireUser,
  handle(async (req, res) => {
    const result = await sweepOwner(uidOf(req));
    res.json({ raised: result.raised.length, unchanged: result.unchanged, scanned: result.scanned, nudges: result.raised });
  }),
);

api.patch(
  '/nudges/:id',
  requireUser,
  handle(async (req, res) => {
    const ownerId = uidOf(req);
    const nudge = await repo.getNudge(ownerId, param(req, 'id'));
    if (!nudge) {
      res.status(404).json({ error: 'not_found', message: 'no such nudge' });
      return;
    }

    const state = (req.body as { state?: NudgeState }).state;
    if (state !== 'pending' && state !== 'done' && state !== 'dismissed') {
      res.status(400).json({ error: 'bad_state', message: 'state must be pending, done or dismissed' });
      return;
    }

    const updated = { ...nudge, state, updatedAt: new Date().toISOString() };
    await repo.putNudge(updated);
    res.json(updated);
  }),
);

// ---------------------------------------------------------------------------
// Usage / cost
// ---------------------------------------------------------------------------

api.get(
  '/usage',
  requireUser,
  handle(async (req, res) => {
    res.json(await repo.usageSummary(uidOf(req)));
  }),
);

// ---------------------------------------------------------------------------
// Internal - Cloud Scheduler and Pub/Sub only
// ---------------------------------------------------------------------------

export const internal = Router();

internal.post(
  '/nudges/sweep',
  requireScheduler,
  handle(async (_req, res) => {
    const { sweepAll } = await import('../nudges/runner.js');
    const result = await sweepAll();
    console.log(JSON.stringify({ severity: 'NOTICE', message: 'nudge sweep complete', ...result }));
    res.json(result);
  }),
);

/**
 * The Pub/Sub push endpoint: one queued analysis task per delivery.
 *
 * Authenticated by the same OIDC verification as Cloud Scheduler, because
 * Pub/Sub signs its push with a service-account token in exactly the same way.
 *
 * The status codes here are load-bearing. Pub/Sub retries on any non-2xx, so:
 *
 * - Unparseable body, unknown task, or a posting that no longer exists → 204.
 *   These will never succeed, and retrying them forever is a redelivery loop.
 * - The work failed with attempts remaining → 503, so Pub/Sub redelivers with
 *   backoff. Vertex rate limits are the likely failure and they clear.
 * - The work failed and attempts are exhausted → the task is marked failed and
 *   it returns 204, because retrying a permanent failure forever would spend a
 *   model call every time. The failure is recorded and shown in the batch.
 * - Already done, or the posting already carries an analysis → 204 immediately.
 *   At-least-once delivery means this is a normal occurrence, not an error.
 */
/** How many times one task may be attempted before it is called a failure. */
const MAX_TASK_ATTEMPTS = 3;

internal.post(
  '/tasks/process',
  requireScheduler,
  handle(async (req, res) => {
    const message = decodeTaskMessage(req.body);
    if (!message) {
      console.warn(JSON.stringify({ severity: 'WARNING', message: 'undecodable pubsub push, dropping' }));
      res.status(204).end();
      return;
    }

    const task = await repo.getTask(message.ownerId, message.taskId);
    if (!task || task.state === 'done') {
      res.status(204).end();
      return;
    }

    const job = await repo.getJob(message.ownerId, message.targetId);
    if (!job) {
      await repo.putTask({ ...task, state: 'failed', error: 'posting no longer exists', updatedAt: new Date().toISOString() });
      res.status(204).end();
      return;
    }

    // Pub/Sub delivers at least once, and a duplicate delivery arriving after
    // the work finished would spend another model call for a result already on
    // the document. Same guard as `/jobs/:id/analyse`, for the same reason.
    if (job.analysis) {
      await repo.putTask({ ...task, state: 'done', error: null, updatedAt: new Date().toISOString() });
      res.status(204).end();
      return;
    }

    await repo.putTask({ ...task, state: 'running', attempts: task.attempts + 1, updatedAt: new Date().toISOString() });

    try {
      const { analysis, usage } = await analyseJobPosting(job);
      const now = new Date().toISOString();
      await repo.putJob({ ...job, analysis, updatedAt: now });
      await repo.recordUsage({ ownerId: message.ownerId, operation: 'analyse_job', ...usage, at: now });
      await repo.putTask({ ...task, state: 'done', attempts: task.attempts + 1, error: null, updatedAt: now });

      console.log(
        JSON.stringify({ severity: 'INFO', message: 'task complete', taskId: task.id, costUsd: usage.costUsd }),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'analysis failed';
      const attempts = task.attempts + 1;
      const now = new Date().toISOString();

      /*
       * Bounded retry, using Pub/Sub's own redelivery.
       *
       * The synchronous path capped concurrency at four because Vertex
       * rate-limits; Pub/Sub has no such cap and can deliver the whole batch at
       * once, so a transient 429 is the most likely failure here. Returning a
       * non-2xx asks Pub/Sub to redeliver with backoff, which is exactly the
       * behaviour wanted - but only while attempts remain, because retrying a
       * permanent failure forever would spend a model call every time. The
       * count lives on the document, so it survives across deliveries.
       */
      if (attempts < MAX_TASK_ATTEMPTS) {
        await repo.putTask({ ...task, state: 'queued', attempts, error: reason, updatedAt: now });
        console.warn(
          JSON.stringify({ severity: 'WARNING', message: 'task failed, will retry', taskId: task.id, attempts, reason }),
        );
        res.status(503).json({ error: 'retry', message: reason });
        return;
      }

      await repo.putTask({ ...task, state: 'failed', attempts, error: reason, updatedAt: now });
      console.error(JSON.stringify({ severity: 'ERROR', message: 'task failed, giving up', taskId: task.id, attempts, reason }));
    }

    res.status(204).end();
  }),
);
