/**
 * The candidate profile.
 *
 * This is the grounding for every generated letter. Without it the model has
 * nothing but the posting to work from and writes the generic letter the whole
 * product exists to avoid — so the empty state says that out loud rather than
 * letting the user discover it through a bad draft.
 */

import { useEffect, useState } from 'react';
import type { UserProfile } from '../../shared/types';
import { apiClient, ApiError } from '../lib/api';
import { Button, Card, CardHeader, Field, Input, Spinner, Textarea } from '../components/ui';

export function ProfileView({ onSaved }: { onSaved: () => void }) {
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    apiClient
      .profile()
      .then(setProfile)
      .catch((err) => setError(err instanceof ApiError ? err.message : String(err)));
  }, []);

  async function save(): Promise<void> {
    if (!profile) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const next = await apiClient.saveProfile(profile);
      setProfile(next);
      setSaved(true);
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  if (!profile) {
    return (
      <Card>
        <div className="p-8">
          <Spinner label="Loading profile…" />
        </div>
      </Card>
    );
  }

  const thin = !profile.fullName || !profile.background;

  return (
    <Card className="max-w-3xl">
      <CardHeader
        title="Your profile"
        subtitle="Every generated letter is grounded in this. The model is instructed never to invent experience, so what is missing here simply will not appear."
      />

      <div className="space-y-5 p-5">
        {thin && (
          <p className="rounded-lg border border-state-interview/30 bg-state-interview/8 px-3.5 py-2.5 text-xs leading-relaxed text-state-interview">
            Fill in at least your name and background before generating. With an empty profile the model can only echo the job description back.
          </p>
        )}

        <div className="grid gap-5 sm:grid-cols-2">
          <Field label="Full name">
            <Input value={profile.fullName} onChange={(e) => setProfile({ ...profile, fullName: e.target.value })} placeholder="Arpan Patra" />
          </Field>
          <Field label="Years of experience">
            <Input
              type="number"
              min={0}
              max={60}
              value={profile.yearsExperience ?? ''}
              onChange={(e) => setProfile({ ...profile, yearsExperience: e.target.value === '' ? null : Number(e.target.value) })}
              placeholder="4"
            />
          </Field>
        </div>

        <Field label="Headline" hint="one line, how you describe yourself">
          <Input
            value={profile.headline}
            onChange={(e) => setProfile({ ...profile, headline: e.target.value })}
            placeholder="Full Stack Software Engineer building scalable web applications"
          />
        </Field>

        <Field label="Skills" hint="comma separated">
          <Input
            value={profile.skills.join(', ')}
            onChange={(e) =>
              setProfile({
                ...profile,
                skills: e.target.value
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean),
              })
            }
            placeholder="React, Next.js, Node.js, Express, PostgreSQL, GCP"
          />
        </Field>

        <Field label="Background" hint="what you have actually shipped — specifics beat adjectives">
          <Textarea
            rows={8}
            value={profile.background}
            onChange={(e) => setProfile({ ...profile, background: e.target.value })}
            placeholder="Led the rewrite of a payments dashboard used by 40k merchants; cut p95 load from 4.2s to 900ms…"
          />
        </Field>

        <div className="flex items-center gap-3">
          <Button variant="primary" onClick={save} disabled={saving}>
            {saving ? 'Saving…' : 'Save profile'}
          </Button>
          {saved && <span className="text-xs text-state-offer">Saved.</span>}
          {error && <span className="text-xs text-state-reject">{error}</span>}
        </div>
      </div>
    </Card>
  );
}
