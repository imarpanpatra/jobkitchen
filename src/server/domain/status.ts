/**
 * The application status machine.
 *
 * The track names exactly four phases — Applied, Interview, Offer, Reject — so
 * those are the states, and nothing else is invented. What the track does not
 * say is which moves are legal, and that matters: a dashboard that lets a
 * rejected application slide back to "Interview" has no state machine, it has a
 * dropdown, and its transition history stops meaning anything.
 *
 * Rules:
 * - Applied is the only entry state.
 * - Interview is re-enterable (round two is still Interview) and that repeat is
 *   recorded, because "third round, three weeks, no movement" is exactly the
 *   signal a nudge should fire on.
 * - Reject is terminal. Reopening happens by creating a new application, which
 *   keeps the closed one's history intact.
 */

import type { Application, ApplicationStatus, StatusTransition } from '../../shared/types.js';

export const STATUSES: ApplicationStatus[] = ['Applied', 'Interview', 'Offer', 'Reject'];

const LEGAL: Record<ApplicationStatus, ApplicationStatus[]> = {
  Applied: ['Interview', 'Offer', 'Reject'],
  Interview: ['Interview', 'Offer', 'Reject'],
  Offer: ['Reject'],
  Reject: [],
};

export function isStatus(value: unknown): value is ApplicationStatus {
  return typeof value === 'string' && (STATUSES as string[]).includes(value);
}

export interface TransitionCheck {
  allowed: boolean;
  reason: string | null;
}

export function canTransition(from: ApplicationStatus, to: ApplicationStatus): TransitionCheck {
  if (from === to && to !== 'Interview') {
    return { allowed: false, reason: `already ${from}; nothing to record` };
  }
  if (!LEGAL[from].includes(to)) {
    const options = LEGAL[from];
    return {
      allowed: false,
      reason:
        options.length === 0
          ? `${from} is terminal — create a new application instead of reopening this one`
          : `${from} can only move to ${options.join(', ')}`,
    };
  }
  return { allowed: true, reason: null };
}

export interface TransitionResult {
  application: Application;
  transition: StatusTransition;
}

export function applyTransition(
  application: Application,
  to: ApplicationStatus,
  options: { note?: string; by?: StatusTransition['by']; at?: string } = {},
): TransitionResult {
  const check = canTransition(application.status, to);
  if (!check.allowed) {
    throw new IllegalTransitionError(application.status, to, check.reason ?? 'illegal transition');
  }

  const at = options.at ?? new Date().toISOString();
  const transition: StatusTransition = {
    from: application.status,
    to,
    at,
    by: options.by ?? 'user',
    ...(options.note ? { note: options.note } : {}),
  };

  return {
    application: {
      ...application,
      status: to,
      transitions: [...application.transitions, transition],
      updatedAt: at,
    },
    transition,
  };
}

export class IllegalTransitionError extends Error {
  readonly from: ApplicationStatus;
  readonly to: ApplicationStatus;

  constructor(from: ApplicationStatus, to: ApplicationStatus, reason: string) {
    super(`cannot move ${from} to ${to}: ${reason}`);
    this.name = 'IllegalTransitionError';
    this.from = from;
    this.to = to;
  }
}

/** Days between an ISO timestamp and now, floored. Negative means the future. */
export function daysSince(iso: string | null, now: Date = new Date()): number | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  return Math.floor((now.getTime() - then) / 86_400_000);
}

/** Days from now until an ISO date. Negative means it already passed. */
export function daysUntil(iso: string | null, now: Date = new Date()): number | null {
  if (!iso) return null;
  const then = Date.parse(iso.length === 10 ? `${iso}T23:59:59Z` : iso);
  if (Number.isNaN(then)) return null;
  return Math.ceil((then - now.getTime()) / 86_400_000);
}

/** The outcome an application reached, for weighting historical exemplars. */
export function terminalOutcome(application: Application): ApplicationStatus | null {
  if (application.status === 'Offer' || application.status === 'Reject') return application.status;
  return application.status;
}
