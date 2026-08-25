/**
 * Authenticates Cloud Scheduler calling the nudge runner.
 *
 * Scheduler is configured with an OIDC token whose audience is the Cloud Run
 * URL, so this verifies a real Google-signed token and checks both the audience
 * and the service-account email. It does not settle for the presence of the
 * `X-CloudScheduler` header, which any client can set.
 *
 * The endpoint has to be reachable by Scheduler, so it cannot hide behind the
 * user-facing auth — which is exactly why it gets its own verification path
 * rather than an "internal" flag on a normal route.
 */

import type { NextFunction, Request, Response } from 'express';
import { OAuth2Client } from 'google-auth-library';

const client = new OAuth2Client();

export async function requireScheduler(req: Request, res: Response, next: NextFunction): Promise<void> {
  // Local development: a shared secret, and only when one is configured.
  const secret = process.env.NUDGE_RUNNER_SECRET;
  if (secret && req.headers['x-nudge-secret'] === secret) {
    next();
    return;
  }

  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';

  if (token === '') {
    res.status(401).json({ error: 'unauthenticated', message: 'This endpoint is invoked by Cloud Scheduler with an OIDC token.' });
    return;
  }

  const audience = process.env.SCHEDULER_AUDIENCE;
  const expectedEmail = process.env.SCHEDULER_SERVICE_ACCOUNT;

  try {
    const ticket = await client.verifyIdToken({ idToken: token, ...(audience ? { audience } : {}) });
    const payload = ticket.getPayload();

    if (!payload) {
      res.status(401).json({ error: 'invalid_token', message: 'OIDC token carried no payload' });
      return;
    }

    if (expectedEmail && payload.email !== expectedEmail) {
      res.status(403).json({
        error: 'wrong_caller',
        message: `token belongs to ${payload.email ?? 'an unknown principal'}, not the scheduler service account`,
      });
      return;
    }

    next();
  } catch (error) {
    res.status(401).json({
      error: 'invalid_token',
      message: error instanceof Error ? error.message : 'OIDC token could not be verified',
    });
  }
}
