// Settings: a titled group of items, and a set of choices as rows.
import type { JSX } from "nsh";
import { View } from "nsh";
import { Radio, RadioGroup } from "nsh/base";
import { Icon } from "./icons";
import { Group, RowLine, T } from "./list";
import { colors, focusRing } from "./theme";
import { dense, duration } from "./tokens";

/**
 * A titled group of settings items on one card. `hint` is the note under it, `aside` sits at the title's end (a count, a
 * quiet action); an empty `title` leaves the card under the page's own heading.
 */
export function SettingsGroup(props: { title: string; hint?: string; aside?: JSX.Element; testID?: string; children: JSX.Element }) {
  return <Group testID={props.testID} title={props.title} trailing={props.aside} foot={props.hint}>{props.children}</Group>;
}

/** One choice of a `SettingsChoices` group. */
export type SettingsChoice = { id: string; label: string; detail?: string; testID?: string };

/**
 * A group of exclusive choices (a language, a mode) as rows of a `SettingsGroup`: the picked one checked, each row
 * taking the ghost hover fill.
 */
export function SettingsChoices(props: { choices: SettingsChoice[]; selected: string | null; onPick: (id: string) => void }) {
  return (
    <RadioGroup>
      <Each of={props.choices} key={(c) => c.id}>
        {(c) => (
          <Radio
            testID={c().testID}
            checked={c().id === props.selected}
            onChange={() => props.onPick(c().id)}
            accessibilityLabel={c().label}
            hoverStyle={{ backgroundColor: colors.codeFill }}
            activeStyle={{ backgroundColor: colors.wash }}
            focusStyle={focusRing(-3)}
            style={{
              minHeight: c().detail ? (dense() ? 54 : 60) : dense() ? 42 : 50, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: dense() ? 14 : 16, paddingVertical: 8,
              transitionProperty: "background-color", transitionDuration: duration.quick,
            }}
          >
            <RowLine />
            <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
              <T t="row">{c().label}</T>
              <If when={c().detail}><T t="subh" c={colors.muted}>{c().detail!}</T></If>
            </View>
            <View style={{ width: 20, alignItems: "center" }}>
              <If when={c().id === props.selected}>
                <View testID={`choice-check-${c().testID}`}><Icon name="check" size={dense() ? 15 : 19} weight={2.2} tint={colors.text} /></View>
              </If>
            </View>
          </Radio>
        )}
      </Each>
    </RadioGroup>
  );
}
