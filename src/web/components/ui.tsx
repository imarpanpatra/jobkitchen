/** The small shared vocabulary the views are assembled from. */

import type { ReactNode } from 'react';
import type { ApplicationStatus } from '../../shared/types';

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx('rounded-xl border border-ink-800 bg-ink-900/60 backdrop-blur-sm', className)}>{children}</div>;
}

export function CardHeader({ title, subtitle, action }: { title: string; subtitle?: string; action?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-ink-800 px-5 py-4">
      <div className="min-w-0">
        <h2 className="text-sm font-semibold tracking-tight text-ink-100">{title}</h2>
        {subtitle && <p className="mt-0.5 text-xs leading-relaxed text-ink-500">{subtitle}</p>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

type ButtonProps = {
  children: ReactNode;
  onClick?: () => void;
  variant?: 'primary' | 'ghost' | 'outline' | 'danger';
  size?: 'sm' | 'md';
  disabled?: boolean;
  type?: 'button' | 'submit';
  title?: string;
  className?: string;
};

export function Button({ children, onClick, variant = 'outline', size = 'md', disabled, type = 'button', title, className }: ButtonProps) {
  const base =
    'inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-flame-500';
  const sizes = { sm: 'px-2.5 py-1.5 text-xs', md: 'px-3.5 py-2 text-sm' };
  const variants = {
    primary: 'bg-flame-500 text-ink-950 hover:bg-flame-400',
    outline: 'border border-ink-800 bg-ink-850 text-ink-100 hover:border-ink-700 hover:bg-ink-800',
    ghost: 'text-ink-300 hover:bg-ink-850 hover:text-ink-100',
    danger: 'border border-state-reject/40 text-state-reject hover:bg-state-reject/10',
  };
  return (
    <button type={type} onClick={onClick} disabled={disabled} title={title} className={cx(base, sizes[size], variants[variant], className)}>
      {children}
    </button>
  );
}

const STATUS_STYLES: Record<ApplicationStatus, string> = {
  Applied: 'bg-state-applied/12 text-state-applied border-state-applied/30',
  Interview: 'bg-state-interview/12 text-state-interview border-state-interview/30',
  Offer: 'bg-state-offer/12 text-state-offer border-state-offer/30',
  Reject: 'bg-state-reject/12 text-state-reject border-state-reject/30',
};

export function StatusPill({ status }: { status: ApplicationStatus }) {
  return (
    <span className={cx('inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium', STATUS_STYLES[status])}>
      {status}
    </span>
  );
}

export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'good' | 'warn' | 'bad' | 'flame' }) {
  const tones = {
    neutral: 'border-ink-800 bg-ink-850 text-ink-300',
    good: 'border-state-offer/30 bg-state-offer/10 text-state-offer',
    warn: 'border-state-interview/30 bg-state-interview/10 text-state-interview',
    bad: 'border-state-reject/30 bg-state-reject/10 text-state-reject',
    flame: 'border-flame-500/30 bg-flame-500/10 text-flame-400',
  };
  return <span className={cx('inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-medium', tones[tone])}>{children}</span>;
}

export function Stat({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: 'flame' | 'good' }) {
  return (
    <Card className="px-4 py-3.5">
      <p className="text-[11px] font-medium uppercase tracking-wider text-ink-500">{label}</p>
      <p className={cx('mt-1.5 font-mono text-2xl font-semibold tabular-nums', tone === 'flame' ? 'text-flame-400' : tone === 'good' ? 'text-state-offer' : 'text-ink-100')}>
        {value}
      </p>
      {hint && <p className="mt-1 text-[11px] leading-relaxed text-ink-500">{hint}</p>}
    </Card>
  );
}

export function Empty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
      <p className="text-sm font-medium text-ink-300">{title}</p>
      {hint && <p className="max-w-md text-xs leading-relaxed text-ink-500">{hint}</p>}
      {action}
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-xs text-ink-500">
      <span className="h-3 w-3 animate-spin rounded-full border-2 border-ink-700 border-t-flame-500" />
      {label}
    </span>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="text-xs font-medium text-ink-300">{label}</span>
      {hint && <span className="ml-2 text-[11px] text-ink-500">{hint}</span>}
      <div className="mt-1.5">{children}</div>
    </label>
  );
}

const INPUT =
  'w-full rounded-lg border border-ink-800 bg-ink-950 px-3 py-2 text-sm text-ink-100 placeholder:text-ink-700 focus:border-flame-500/60 focus:outline-none';

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cx(INPUT, props.className)} />;
}

export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={cx(INPUT, 'resize-y font-mono text-xs leading-relaxed', props.className)} />;
}
