'use client';

import type { ReactNode } from 'react';
import CountUp from './react-bits/CountUp';
import FadeContent from './react-bits/FadeContent';
import ShinyText from './react-bits/ShinyText';
import SpotlightCard from './react-bits/SpotlightCard';

/** Thin wrappers that fit React Bits components to this dashboard's own tokens. All of them honour prefers-reduced-motion. */

/** Loading line with a soft shine instead of static grey text. */
export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p className="muted loading" role="status" aria-live="polite">
      <ShinyText text={label} color="var(--muted)" shineColor="var(--fg)" speed={2.2} delay={0.4} />
    </p>
  );
}

/** A card whose edge catches a spotlight that follows the pointer. Looks like `.card` at rest. */
export function SpotCard({ children, className = '', ...rest }: { children: ReactNode; className?: string } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <SpotlightCard className={`card spot ${className}`} spotlightColor="var(--accent)" intensity={0.16} spotlightSize={220} borderGlow={0.7} proximity={40} {...rest}>
      {children}
    </SpotlightCard>
  );
}

/** Whole numbers count up once when they scroll into view. */
export function Num({ value }: { value: number }) {
  return <CountUp to={value} duration={1} separator="," trigger="view" />;
}

/** Fades a page in when it opens; short and transform free so tables never jump. */
export function PageFade({ children }: { children: ReactNode }) {
  return (
    <FadeContent trigger="mount" duration={0.35} initialOpacity={0}>
      {children}
    </FadeContent>
  );
}

/** Centered empty state with an optional action. */
export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <span className="empty-mark" aria-hidden="true" />
      <b>{title}</b>
      {children && <span className="muted">{children}</span>}
    </div>
  );
}
