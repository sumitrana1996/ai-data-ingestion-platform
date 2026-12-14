import type { Tab } from '@/lib/permissions';

const PATHS: Record<Tab, string> = {
  overview: 'M3 3h7v9H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 16h7v5H3z',
  sources: 'M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6M20 5c0 1.7-3.6 3-8 3S4 6.7 4 5s3.6-3 8-3 8 1.3 8 3z',
  connections: 'M9 15l6-6M10 6.5l1.5-1.5a3.5 3.5 0 0 1 5 5L15 11.5M14 17.5 12.5 19a3.5 3.5 0 0 1-5-5L9 12.5',
  search: 'M20 20l-3.5-3.5M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0z',
  memory: 'M12 3a6 6 0 0 0-6 6c0 2 1 3.5 2 4.5V17h8v-3.5c1-1 2-2.5 2-4.5a6 6 0 0 0-6-6zM9 20h6',
  memorymap: 'M6 6a2 2 0 1 0 0 .01M18 8a2 2 0 1 0 0 .01M12 18a2 2 0 1 0 0 .01M7.7 7.2l8.6 1M7 8l4 8m1.5-8 4.5.4M13 16.3l4-6',
  import: 'M12 3v12m0 0-4-4m4 4 4-4M4 17v3h16v-3',
  agents: 'M9 4h6v4H9zM5 11h14v8H5zM9 15h.01M15 15h.01M12 8v3',
  brain: 'M3 12h4l2-6 4 12 2-6h6',
  connect: 'M8 12h8M12 8v8M4 4h6v6H4zM14 14h6v6h-6z',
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
