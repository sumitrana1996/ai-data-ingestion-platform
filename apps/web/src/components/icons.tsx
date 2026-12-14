import type { Tab } from '@/lib/permissions';

const PATHS: Record<Tab, string> = {
  overview: 'M3 3h7v9H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 16h7v5H3z',
  sources: 'M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6M20 5c0 1.7-3.6 3-8 3S4 6.7 4 5s3.6-3 8-3 8 1.3 8 3z',
  connections: 'M9 15l6-6M10 6.5l1.5-1.5a3.5 3.5 0 0 1 5 5L15 11.5M14 17.5 12.5 19a3.5 3.5 0 0 1-5-5L9 12.5',
  search: 'M20 20l-3.5-3.5M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0z',
  keys: 'M12 15a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM11 12l9-9m-3 3 3 3',
  usage: 'M4 20V10m6 10V4m6 16v-7m4 7H2',
  team: 'M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM2 20c0-3.5 3-6 7-6s7 2.5 7 6M16 4.5a3.5 3.5 0 0 1 0 7M18 14c2.5.6 4 2.5 4 6',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  settings: 'M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M19 5l-2 2M7 17l-2 2',
};

export function NavIcon({ tab }: { tab: Tab }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={PATHS[tab]} />
    </svg>
  );
}
