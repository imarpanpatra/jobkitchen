/**
 * The nudge inbox, and the rules that produced it.
 *
 * The rule list is rendered from the server's own `/nudges/rules`, so what the
 * user reads is what the engine actually runs - not a paraphrase in the UI that
 * drifts the first time a threshold changes.
 */

import { useEffect, useState } from 'react';
import type { Nudge } from '../../shared/types';
import { apiClient, ApiError, type NudgeRule } from '../lib/api';
import { Badge, Button, Card, CardHeader, Empty, Spinner, cx } from '../components/ui';

export function NudgesView({ nudges, onChanged }: { nudges: Nudge[]; onChanged: () => void }) {
  const [rules, setRules] = useState<NudgeRule[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    apiClient.nudgeRules().then(setRules).catch(() => setRules([]));
  }, []);

  async function runNow(): Promise<void> {
    setRunning(true);
    setError(null);
    setNotice(null);
    try {
      const result = await apiClient.runNudges();
      setNotice(
        `Scanned ${result.scanned} application(s): ${result.raised} new nudge(s), ${result.unchanged} already raised.` +
          (result.unchanged > 0 ? ' Re-running is a no-op by design - nudge ids are derived from the rule and the due date.' : ''),
      );
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  }

  async function setState(nudge: Nudge, state: Nudge['state']): Promise<void> {
    await apiClient.updateNudge(nudge.id, state);
    onChanged();
  }

  const pending = nudges.filter((n) => n.state === 'pending');
  const handled = nudges.filter((n) => n.state !== 'pending');

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader
          title="Scheduled nudges"
          subtitle="Cloud Scheduler runs this sweep daily against the Cloud Run service with an OIDC token. The same code path runs here."
          action={
            <div className="flex items-center gap-3">
              {running && <Spinner />}
              <Button size="sm" variant="primary" onClick={runNow} disabled={running}>
                Run the sweep now
              </Button>
            </div>
          }
        />

        {notice && <p className="border-b border-ink-800 bg-ink-850/60 px-5 py-2.5 text-xs text-ink-300">{notice}</p>}
        {error && <p className="border-b border-state-reject/25 bg-state-reject/8 px-5 py-2.5 text-xs text-state-reject">{error}</p>}

        {pending.length === 0 ? (
          <Empty title="Nothing needs chasing." hint="Rules fire on silence, deadlines and unsent drafts. An empty inbox means none of them are true right now." />
        ) : (
          <ul className="divide-y divide-ink-850">
            {pending.map((nudge) => (
              <li key={nudge.id} className="flex flex-wrap items-start gap-4 px-5 py-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium text-ink-100">{nudge.title}</p>
                    <Badge tone="flame">{nudge.ruleId}</Badge>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-ink-500">{nudge.body}</p>
                  <p className="mt-1.5 font-mono text-[11px] text-ink-700">due {nudge.dueAt.slice(0, 10)}</p>
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setState(nudge, 'done')}>
                    Done
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setState(nudge, 'dismissed')}>
                    Dismiss
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {rules.length > 0 && (
        <Card>
          <CardHeader title="The rules" subtitle="Read from the running engine, not restated here." />
          <ul className="divide-y divide-ink-850">
            {rules.map((rule) => (
              <li key={rule.id} className="flex flex-wrap items-baseline gap-3 px-5 py-3">
                <span className="font-mono text-[11px] text-flame-400">{rule.id}</span>
                <span className="text-xs text-ink-300">{rule.describe}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {handled.length > 0 && (
        <Card>
          <CardHeader title={`Handled (${handled.length})`} />
          <ul className="divide-y divide-ink-850">
            {handled.map((nudge) => (
              <li key={nudge.id} className="flex items-center gap-3 px-5 py-2.5">
                <span className={cx('text-xs', nudge.state === 'done' ? 'text-state-offer' : 'text-ink-700')}>{nudge.state}</span>
                <span className="truncate text-xs text-ink-500">{nudge.title}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
