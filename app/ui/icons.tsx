import type { TextStyle } from "nsh";
import { Icon as SetIcon } from "nsh-icon";
import { ArrowDown, ChevronUp, EyeOff, History, Images, Layers, Maximize2, Menu, Minimize2, Minus, Reply, Replace, RotateCcw, SunMoon, TableOfContents, ZoomIn, ZoomOut } from "nsh-icon-lucide";

/** The GitHub mark, filled with the text color (Lucide ships no brand icons). */
const GITHUB = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>`,
)}`;

/** Noob's own icons: strokes in a box of 24, all of one hand. */
const PATHS = {
  "today": "M3 13.5 5.6 5.8A2 2 0 0 1 7.5 4.5h9a2 2 0 0 1 1.9 1.3L21 13.5V17a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17zM3 13.5h5.2a3.8 3.8 0 0 0 7.6 0H21",
  "project": "M3 7.5A2.5 2.5 0 0 1 5.5 5h3.4l2 2.2h7.6A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z",
  "clock": "M12 7.2V12l3.2 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z",
  "automation": "M4.2 9.2A8.5 8.5 0 1 1 3.5 13M4 4.5v4.8h4.8M12 8v4.4l3 1.8",
  "compose": "M11.5 5H7a3 3 0 0 0-3 3v9a3 3 0 0 0 3 3h9a3 3 0 0 0 3-3v-4.5M9.5 14.5l.7-3L18.1 3.6a1.6 1.6 0 0 1 2.3 2.3L12.5 13.8z",
  "search": "M16.2 16.2 20.5 20.5M18 10.8a7.2 7.2 0 1 1-14.4 0 7.2 7.2 0 0 1 14.4 0z",
  "chevron": "m9.5 5.5 6.5 6.5-6.5 6.5",
  "back": "m14.5 5.5-6.5 6.5 6.5 6.5",
  "chevron-down": "m5.5 9.5 6.5 6.5 6.5-6.5",
  "updown": "m8 9.5 4-4 4 4M8 14.5l4 4 4-4",
  "close": "m6 6 12 12M18 6 6 18",
  "check": "m5 12.5 4.5 4.5L19 7.5",
  "plus": "M12 5v14M5 12h14",
  "more": "M5.5 12h.01M12 12h.01M18.5 12h.01",
  "merge": "M7 8.5v7M7 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM7 20.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM17 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM7 8.5c0 2 2 3.5 4.5 3.5h3",
  "warning": "M12 9.5v4M12 16.7h.01M10.3 4.6 2.9 17.4A2 2 0 0 0 4.6 20.4h14.8a2 2 0 0 0 1.7-3L13.7 4.6a2 2 0 0 0-3.4 0z",
  "play": "M8 5.5v13l10.5-6.5z",
  "stop": "M7.5 7.5h9v9h-9zM21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z",
  "pause": "M9 6v12M15 6v12",
  "knowledge": "M12 6.5C10 5 7 4.5 3.5 4.7v13.5c3.5-.2 6.5.3 8.5 1.8 2-1.5 5-2 8.5-1.8V4.7C17 4.5 14 5 12 6.5zM12 6.5V20",
  "skill": "M4 5.5h6v6H4zM4 14h6v6H4zM12.5 14h6v6h-6zM15.5 3.2l4.3 4.3-4.3 4.3-4.3-4.3z",
  "machine": "M5.5 4.5h13A1.5 1.5 0 0 1 20 6v3.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 9.5V6a1.5 1.5 0 0 1 1.5-1.5zM5.5 13h13a1.5 1.5 0 0 1 1.5 1.5V18a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18v-3.5A1.5 1.5 0 0 1 5.5 13zM7.5 7.8h.01M7.5 16.3h.01",
  "settings": "M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4zM10.3 3.5h3.4l.5 2.5 1.7 1 2.4-.9 1.7 3-1.9 1.6v2.6l1.9 1.6-1.7 3-2.4-.9-1.7 1-.5 2.5h-3.4l-.5-2.5-1.7-1-2.4.9-1.7-3 1.9-1.6v-2.6L4 9.1l1.7-3 2.4.9 1.7-1z",
  "bell": "M6 10a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4S6 15 6 10zM10 19.5a2.2 2.2 0 0 0 4 0",
  "mic": "M12 3.5a3 3 0 0 0-3 3V12a3 3 0 0 0 6 0V6.5a3 3 0 0 0-3-3zM5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3",
  "image": "M5.5 4.5h13A2.5 2.5 0 0 1 21 7v10a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17V7a2.5 2.5 0 0 1 2.5-2.5zM3.5 17l4.8-4.5 3.5 3.2 3.7-4.2 5 5M8.5 9.3h.01",
  "clip": "m19.5 11.5-7.4 7.4a4.6 4.6 0 0 1-6.5-6.5l7.9-7.9a3 3 0 0 1 4.3 4.3l-7.7 7.7a1.5 1.5 0 0 1-2.1-2.1l6.8-6.8",
  "arrow-up": "M12 19.5V5M5.5 11.5 12 5l6.5 6.5",
  "document": "M13.5 3.5H7.5A2 2 0 0 0 5.5 5.5v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8.5zM13.5 3.5v5h5M9 13h6M9 16.5h4",
  "lock": "M7.5 10.5h9A1.5 1.5 0 0 1 18 12v6.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 18.5V12a1.5 1.5 0 0 1 1.5-1.5zM8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5",
  "person": "M12 11.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20.5c.6-4 3.7-6 7.5-6s6.9 2 7.5 6",
  "key": "M14.5 14.5a5 5 0 1 0-4.7-3.3L4 17v3h3l1-1v-2h2l2.3-2.3c.7.2 1.5.2 2.2-.2zM16.2 8.3h.01",
  "link": "M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1",
  "globe": "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM3 12h18M12 3c2.5 2.5 3.7 5.5 3.7 9s-1.2 6.5-3.7 9c-2.5-2.5-3.7-5.5-3.7-9S9.5 5.5 12 3z",
  "laptop": "M6 5h12a1.5 1.5 0 0 1 1.5 1.5V15h-15V6.5A1.5 1.5 0 0 1 6 5zM2.5 18.5h19",
  "terminal": "M5.5 4.5h13A2.5 2.5 0 0 1 21 7v10a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17V7a2.5 2.5 0 0 1 2.5-2.5zM7 9l3 3-3 3M12.5 15H17",
  "desktop": "M4.5 4.5h15A1.5 1.5 0 0 1 21 6v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 15V6a1.5 1.5 0 0 1 1.5-1.5zM8.5 20h7M12 16.5V20",
  "phone": "M8.5 3h7A1.5 1.5 0 0 1 17 4.5v15a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 19.5v-15A1.5 1.5 0 0 1 8.5 3zM11 18h2",
  "calendar": "M6 5.5h12A2 2 0 0 1 20 7.5v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-10a2 2 0 0 1 2-2zM4 10h16M8.5 3.5v4M15.5 3.5v4",
  "bubble": "M12 4.5c-5 0-8.5 3-8.5 7 0 2.2 1 4 2.7 5.3L5.5 20l4-1.8c.8.2 1.6.3 2.5.3 5 0 8.5-3 8.5-7s-3.5-7-8.5-7z",
  "archive": "M4 5h16v4H4zM5.5 9v8.5a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V9M10 12.5h4",
  "trash": "M5 7h14M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2M6.5 7l.8 11.2a2 2 0 0 0 2 1.8h5.4a2 2 0 0 0 2-1.8L17.5 7M10.3 11v5M13.7 11v5",
  "pencil": "M4.5 19.5l1-4.5L16.3 4.2a1.7 1.7 0 0 1 2.4 0l1.1 1.1a1.7 1.7 0 0 1 0 2.4L9 18.5z",
  "copy": "M9.5 8.5h8A1.5 1.5 0 0 1 19 10v9a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 8 19v-9a1.5 1.5 0 0 1 1.5-1.5zM5.5 15.5A1.5 1.5 0 0 1 4 14V5a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 15 5",
  "share": "M12 14.5V3.5M8 7l4-3.8L16 7M8 10.5H6.5A1.5 1.5 0 0 0 5 12v7a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19v-7a1.5 1.5 0 0 0-1.5-1.5H16",
  "refresh": "M19.5 12a7.5 7.5 0 1 1-2-5.1M19.5 3.5v4h-4",
  "sliders": "M4 7h9M17 7h3M4 17h3M11 17h9M15 9.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4zM9 19.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z",
  "shield": "M12 3.5 5 6v5.5c0 4.3 2.8 7.5 7 9 4.2-1.5 7-4.7 7-9V6z",
  "power": "M12 3.5V12M7 6.5a7.5 7.5 0 1 0 10 0",
  "download": "M12 4v11M7 10.5l5 5 5-5M5 20h14",
  "sidebar": "M5.5 4.5h13A2.5 2.5 0 0 1 21 7v10a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17V7a2.5 2.5 0 0 1 2.5-2.5zM9.5 4.5v15",
  "moon": "M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z",
  "sun": "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M18.7 5.3l-1.4 1.4M6.7 17.3l-1.4 1.4",
  "flag": "M5.5 21V4.5c4-2 8 2 13 0v9c-5 2-9-2-13 0",
  "gauge": "M4.5 17.5a9 9 0 1 1 15 0M12 13.5l3.5-4.5",
  "chat": "M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4A2 2 0 0 1 4 14z",
  "offline": "M3 3l18 18M8.5 8.7A6 6 0 0 0 6 13.5M4 9.5a12 12 0 0 1 2.5-1.9M10.5 6a12 12 0 0 1 9.5 3.5M17.5 13.5a8 8 0 0 0-3-2.6M12 18.5h.01",
  "eye": "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  "plug": "M9 3.5v5M15 3.5v5M6.5 8.5h11V12a5.5 5.5 0 0 1-11 0zM12 17.5v3",
  "wave": "M4 10v4M8 7v10M12 4.5v15M16 8v8M20 10.5v3",
  "filter": "M4 7h16M7 12h10M10 17h4",
  "cmd": "M9 9h6v6H9zM9 9V6.5A2.5 2.5 0 1 0 6.5 9zM15 9h2.5A2.5 2.5 0 1 0 15 6.5zM9 15H6.5A2.5 2.5 0 1 0 9 17.5zM15 15v2.5a2.5 2.5 0 1 0 2.5-2.5z",
} as const;
const drawn = (d: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'><path d='${d}'/></svg>`)}`;
/** The logo in one colour: the cap with its propeller, for the tab bar and the sidebar. */
const NOOB = `data:image/svg+xml,${encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='-0.5 0 19 18' fill='currentColor'><path d='M6 4H1.5a1.5 1.5 0 0 1 0-3H2A10 10 0 0 1 7 3H12.5a1.5 1.5 0 0 1 0 3H12A10 10 0 0 1 8 4.75V9H6z'/><path d='M0 16V15A7 7 0 0 1 14 15H17A1 1 0 0 1 17 17H1A1 1 0 0 1 0 16z'/></svg>")}`;

const DRAWN = Object.fromEntries(Object.entries(PATHS).map(([k, d]) => [k, drawn(d)])) as Record<keyof typeof PATHS, string>;
/** The app's icons by role. The rarer ones are Lucide's (https://lucide.dev), which have the same stroke. */
const ICONS = {
  ...DRAWN,
  "noob": NOOB, "github": GITHUB,
  "eye-off": EyeOff, "photos": Images, "chevron-up": ChevronUp, "minus": Minus, "arrow-down": ArrowDown, "reply": Reply, "contents": TableOfContents, "sun-moon": SunMoon,
  "replace": Replace, "layers": Layers, "menu": Menu, "zoom-in": ZoomIn, "zoom-out": ZoomOut, "maximize": Maximize2, "minimize": Minimize2, "history": History, "restore": RotateCcw,
} satisfies Record<string, string>;

export type IconName = keyof typeof ICONS;

/** An icon in `tint`; `weight` is its stroke in a box of 24 (1.8 by default). */
export function Icon(props: { name: IconName; size?: number; tint: string; weight?: number }) {
  // The icon draws in the text color, which any element takes.
  const style = (): TextStyle => ({ pointerEvents: "none", color: props.tint });
  return <SetIcon icon={ICONS[props.name]} size={props.size ?? 20} strokeWidth={props.name === "noob" || props.name === "github" ? undefined : (props.weight ?? 1.8) + (props.name === "more" ? 1.7 : 0)} style={style()} />;
}
