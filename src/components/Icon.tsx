export type IconName = 'home' | 'connections' | 'library' | 'records' | 'settings' | 'leaf' | 'migration' | 'tool'
  | 'sun' | 'moon' | 'contrast' | 'monitor' | 'laptop' | 'alert' | 'info' | 'close' | 'check' | 'trash' | 'sparkle' | 'folder' | 'search' | 'clock' | 'archive' | 'copy' | 'arrowDown' | 'arrowLeft' | 'chevronLeft' | 'chevronRight' | 'plus' | 'refresh' | 'sidebarClose' | 'sidebarOpen' | 'play'
  | 'terminal' | 'globe' | 'eye' | 'eyeOff' | 'pencil' | 'clipboard' | 'minimize' | 'maximize' | 'ban' | 'download' | 'arrowRight' | 'chevronDown' | 'chevronUp' | 'package'
  | 'cloud' | 'upload' | 'lock' | 'shield' | 'user' | 'link' | 'pin' | 'star'
  | 'arrowUp' | 'arrowUpRight' | 'sliders' | 'command' | 'more' | 'square' | 'columns' | 'keyboard' | 'server' | 'chevronsUpDown' | 'plug' | 'branch' | 'gitWorktree' | 'file' | 'grid' | 'list' | 'bell' | 'quote' | 'atSign' | 'chat'
  | 'folderOpen' | 'shieldOff' | 'gitCompare' | 'splitPlus' | 'smartphone' | 'image' | 'paperclip' | 'slash';
const paths: Record<IconName, string> = {
  sidebarClose: 'M3 6.5A2.5 2.5 0 0 1 5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5zM9 4v16m7-11-3 3 3 3',
  sidebarOpen: 'M3 6.5A2.5 2.5 0 0 1 5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5zM9 4v16m5-11 3 3-3 3',
  home: 'm3.5 10 7-6a2.3 2.3 0 0 1 3 0l7 6V18a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 18zM9.5 16.5h5',
  connections: 'M8 2.5v5M16 2.5v5M5 7.5h14v3a7 7 0 0 1-14 0ZM12 17.5v4M3.5 7.5h17',
  library: 'M4 4h3v16H4zM10.5 4v16M14.5 5l3.5-1 3.5 15-3.5 1zM15.5 9l3.5-1',
  records: 'M3 5v5h5M3.6 9a9 9 0 1 1-.1 5.5M12 7v5l3.5 2',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z',
  leaf: 'M5 19C3 10 8 4 20 4c0 12-6 17-15 15ZM6 18 16 8M11 13v-4M11 13h4',
  migration: 'M4 7h15l-4-4M20 17H5l4 4',
  tool: 'M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5zM8 9.5l2.5 2.5L8 14.5M12.5 15h3.5',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z',
  contrast: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 3v18',
  monitor: 'M3.5 5h17v11h-17zM8.5 20h7M12 16v4',
  laptop: 'M4.5 6.5A1.5 1.5 0 0 1 6 5h12a1.5 1.5 0 0 1 1.5 1.5V16h-15V6.5ZM2 19h20',
  alert: 'M12 9v4M12 16.5v.01M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 11v5.5M12 7.5v.01',
  close: 'M6 6l12 12M18 6 6 18',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  trash: 'M4 7h16M10 11v6M14 11v6M5.5 7l1 12.5A1.5 1.5 0 0 0 8 21h8a1.5 1.5 0 0 0 1.5-1.5L18.5 7M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7',
  sparkle: 'M12 3.5 13.8 9a2 2 0 0 0 1.2 1.2l5.5 1.8-5.5 1.8a2 2 0 0 0-1.2 1.2L12 20.5 10.2 15A2 2 0 0 0 9 13.8L3.5 12 9 10.2A2 2 0 0 0 10.2 9Z',
  file: 'M6.5 3.5h7l4.5 4.5v12.5h-11.5zM13.5 3.5V8H18M9.5 12.5h5M9.5 16h5',
  paperclip: 'M20.2 11.3 11 20.5a5.7 5.7 0 0 1-8-8L12.3 3a4 4 0 0 1 5.7 5.7L8.8 18a2.3 2.3 0 0 1-3.2-3.2l8.2-8.2',
  slash: 'M8 20 16 4',
  image: 'M4.5 5.5h15A1.5 1.5 0 0 1 21 7v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17V7a1.5 1.5 0 0 1 1.5-1.5ZM8.5 10.2a.8.8 0 1 0 0-.01M20.5 15.5l-4.5-4.5-6 6-2.5-2.5L3.5 18',
  grid: 'M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z',
  list: 'M4 6.5h2M9 6.5h11M4 12h2M9 12h11M4 17.5h2M9 17.5h11',
  bell: 'M6 16.5v-5a6 6 0 0 1 12 0v5l1.5 2h-15ZM10 20.5a2 2 0 0 0 4 0',
  folder: 'M3.5 7A1.5 1.5 0 0 1 5 5.5h3.6a1.5 1.5 0 0 1 1.2.6l1 1.4H19a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 18.5H5A1.5 1.5 0 0 1 3.5 17z',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM21 21l-4.8-4.8',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 6.5V12l3.5 2',
  archive: 'M4 8V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2M4 8h16M4 8v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4',
  copy: 'M9 9.5A1.5 1.5 0 0 1 10.5 8h8A1.5 1.5 0 0 1 20 9.5v9a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 9 18.5zM6 15H5.5A1.5 1.5 0 0 1 4 13.5v-8A1.5 1.5 0 0 1 5.5 4h8A1.5 1.5 0 0 1 15 5.5V6',
  arrowDown: 'M12 4.5v15M5.5 13 12 19.5 18.5 13',
  arrowLeft: 'M19 12H5m6 6-6-6 6-6',
  quote: 'M4.5 6v12M9 6h10.5M9 12h10.5M9 18h7',
  chevronLeft: 'm15 5-7 7 7 7',
  chevronRight: 'm9 5 7 7-7 7',
  plus: 'M12 5v14M5 12h14',
  play: 'M7.5 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L8.7 4.5a.8.8 0 0 0-1.2.7Z',
  refresh: 'M20 7v5h-5M4 17v-5h5M6.1 6.1A8 8 0 0 1 20 12M4 12a8 8 0 0 0 13.9 5.9',
  terminal: 'M3 7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3ZM7 9l3 3-3 3m5.5 0H17',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM3.5 9h17M3.5 15h17M12 3c-2.4 2.5-3.6 5.5-3.6 9s1.2 6.5 3.6 9c2.4-2.5 3.6-5.5 3.6-9S14.4 5.5 12 3Z',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12ZM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  eyeOff: 'M3.5 3.5l17 17M10.4 5.6A9 9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.7 3.4M6.6 6.9C4 8.6 2.5 12 2.5 12S6 18.5 12 18.5a9 9 0 0 0 4.3-1.1M9.9 9.9a3 3 0 0 0 4.2 4.2',
  pencil: 'M4.5 19.5h3.8L19 8.8a2.2 2.2 0 0 0-3.1-3.1L5.2 16.4 4.5 19.5ZM14.5 7l2.5 2.5',
  clipboard: 'M9 3.5h6v3H9zM9 5H6.5A1.5 1.5 0 0 0 5 6.5v13A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-13A1.5 1.5 0 0 0 17.5 5H15M8.5 11.5h7M8.5 15.5h5',
  minimize: 'M5 14h5v5M19 10h-5V5M14 10l6-6M4 20l6-6',
  maximize: 'M14 4h6v6M10 20H4v-6M20 4l-6 6M4 20l6-6',
  ban: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM6 6l12 12',
  download: 'M12 4v11M7 10.5l5 5 5-5M4.5 19.5h15',
  arrowRight: 'M5 12h14m-6-6 6 6-6 6',
  chevronDown: 'm6 9 6 6 6-6',
  chevronUp: 'm6 15 6-6 6 6',
  package: 'M12 3 20 7.5v9L12 21l-8-4.5v-9ZM4 7.5l8 4.5 8-4.5M12 12v9M8 5.3l8 4.4',
  cloud: 'M7 19h10.5a4.5 4.5 0 0 0 .7-8.95A6.5 6.5 0 0 0 5.6 9.4 4.8 4.8 0 0 0 7 19Z',
  upload: 'M12 15.5V4.5M7 9l5-5 5 5M4.5 19.5h15',
  lock: 'M6.5 10.5h11A1.5 1.5 0 0 1 19 12v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19v-7a1.5 1.5 0 0 1 1.5-1.5ZM8 10.5v-3a4 4 0 0 1 8 0v3M12 14.5v2',
  shield: 'M12 3 4.5 6v5.5c0 4.6 3.1 8 7.5 9.5 4.4-1.5 7.5-4.9 7.5-9.5V6ZM9 12l2 2 4-4',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4.5 20.5a7.5 7.5 0 0 1 15 0',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  pin: 'M12 17v5M9 3h6l-1 8 4 3H6l4-3-1-8Z',
  star: 'M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9Z',
  arrowUp: 'M12 19.5v-15M5.5 11 12 4.5 18.5 11',
  arrowUpRight: 'M7 17 17 7M7 7h10v10',
  sliders: 'M4 6h16M4 12h16M4 18h16M8 3v6M16 9v6M10 15v6',
  command: 'M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6Z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  square: 'M7 7h10v10H7z',
  columns: 'M4.5 4.5h15a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1ZM12 4.5v15',
  server: 'M5 4h14a1.5 1.5 0 0 1 1.5 1.5v3A1.5 1.5 0 0 1 19 10H5a1.5 1.5 0 0 1-1.5-1.5v-3A1.5 1.5 0 0 1 5 4ZM5 14h14a1.5 1.5 0 0 1 1.5 1.5v3A1.5 1.5 0 0 1 19 20H5a1.5 1.5 0 0 1-1.5-1.5v-3A1.5 1.5 0 0 1 5 14ZM7.5 7h.01M7.5 17h.01M11 7h2M11 17h2',
  chevronsUpDown: 'm8 9.5 4-4 4 4M8 14.5l4 4 4-4',
  plug: 'M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0zM12 17v4',
  branch: 'M6 3v12M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 9a9 9 0 0 1-9 9',
  gitWorktree: 'M6 6a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM6 6v4m0 0h12m-12 0v8m12-8V6a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5ZM18 18v-3m0 3a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM6 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z',
  keyboard: 'M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1ZM7 10h.01M10.5 10h.01M14 10h.01M17 10h.01M8 14h8',
  atSign: 'M16 12a4 4 0 1 1-1.2-2.8M16 8v5a2.5 2.5 0 0 0 5 0v-1a9 9 0 1 0-3.2 6.9',
  chat: 'M4.5 6.5A2 2 0 0 1 6.5 4.5h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H10l-4.5 3v-3H6.5a2 2 0 0 1-2-2z',
  folderOpen: 'M3.5 17V7A1.5 1.5 0 0 1 5 5.5h3.6a1.5 1.5 0 0 1 1.2.6l1 1.4H17.5A1.5 1.5 0 0 1 19 9v2M3.5 17a1.5 1.5 0 0 0 1.5 1.5h12.4a1.5 1.5 0 0 0 1.4-1l1.9-5a1 1 0 0 0-.9-1.5H8.2a1.5 1.5 0 0 0-1.4 1Z',
  shieldOff: 'M12 3 4.5 6v5.5c0 4.6 3.1 8 7.5 9.5 4.4-1.5 7.5-4.9 7.5-9.5V6ZM4 4l16 16',
  gitCompare: 'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 9v6a3 3 0 0 0 3 3h5M18 15V9a3 3 0 0 0-3-3h-5M11.5 15.5 14 18l-2.5 2.5M12.5 3.5 10 6l2.5 2.5',
  splitPlus: 'M4.5 4.5h15a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1ZM11 4.5v15M15.75 9.5v5M13.25 12h5',
  smartphone: 'M8.5 2.5h7a2 2 0 0 1 2 2v15a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2ZM10.5 18.25h3',
};
const filledPaths: Partial<Record<IconName, string>> = {
  contrast: 'M12 3a9 9 0 0 1 0 18V3Z',
};
/*
 * Icon sizes follow the type scale in style.css:
 *   12      tiny chip / clear buttons (11-12px text)
 *   14      buttons, tabs, chips (12-13px text)
 *   16      body, banners, dialogs, toolbars (14-15px text)
 *   18      navigation and headings (14-16px text)
 *   20, 24  empty-state and feature glyphs
 * The stroke thickens as the glyph shrinks so every size renders a ~1.2-1.3px line,
 * matching the stem weight of Segoe UI / YaHei at those sizes.
 */
function opticalStroke(size: number) {
  if (size <= 12) return 2.2;
  if (size <= 14) return 2;
  if (size <= 16) return 1.85;
  if (size <= 18) return 1.75;
  if (size <= 20) return 1.6;
  return 1.5;
}
export function Icon({ name, size = 18, strokeWidth, className }: { name: IconName; size?: number; strokeWidth?: number; className?: string }) {
  const filled = filledPaths[name];
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth ?? opticalStroke(size)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-icon={name}>
      <path d={paths[name]} />
      {filled ? <path d={filled} fill="currentColor" stroke="none" /> : null}
    </svg>
  );
}
