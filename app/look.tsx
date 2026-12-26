// The language and the theme.
// SegmentedControl through the namespace: a runtime before NSH's native iOS controls lacks the export, and a missing named
// import would fail to link. Without it iOS keeps the drawn choices.
import * as nshMobile from "nsh/mobile";
import { type JSX, Storage, signal, setColorScheme, colorScheme } from "nsh";
import { createHub, KEYS } from "./connect";
import { lang, LANG_KEY, L, LANGS } from "./i18n";
import { SettingsChoices } from "./ui";

type SegmentedControlProps = { testID?: string; items: { title: string }[]; selectedIndex: number; onChange: (event: { index: number }) => void };
export const SegmentedControl = (nshMobile as { SegmentedControl?: (props: SegmentedControlProps) => JSX.Element }).SegmentedControl;
export type Hub = ReturnType<typeof createHub>;

export function pickLang(id: string) {
  if (id !== "en" && id !== "zh") return;
  lang.set(id);
  Storage.setItem(LANG_KEY, id);
}

/** English or Chinese; the app speaks English until the owner picks. */
export function LangChoices() {
  return (
    <SettingsChoices
      choices={LANGS.map((l) => ({ id: l.id, label: l.label, testID: `lang-${l.id}` }))}
      selected={lang()}
      onPick={pickLang}
    />
  );
}

/** The appearance the user chose: the system's (the default), or one of its own. */
export type ThemePref = "system" | "light" | "dark";
export const themePref = signal<ThemePref>("system");
export function setTheme(pref: ThemePref) {
  themePref.set(pref);
  setColorScheme(pref);
  if (pref === "system") Storage.removeItem(KEYS.theme);
  else Storage.setItem(KEYS.theme, pref);
}
export function toggleTheme() {
  setTheme(colorScheme() === "dark" ? "light" : "dark");
}
/** The three appearances, for the iOS segmented controls (Auto first, as the system's own). */
export const THEME_PREFS: ThemePref[] = ["system", "light", "dark"];
export const themeTitle = (pref: ThemePref) => pref === "system" ? L("Auto", "自动") : pref === "light" ? L("Light", "浅色") : L("Dark", "深色");

// ---------------------------------------------------------------- small pieces (the gallery's idioms)

/** The report reader's width when it first opens. */
export const READER_WIDTH = 760;
