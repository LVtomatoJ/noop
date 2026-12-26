// How long the chat's images are kept, and how full each machine's disk is.
import type { Desk } from "../desk";
import { MEDIA_DAYS, mediaDaysOf, patches } from "../hub";
import { L } from "../i18n";
import { Big, colors, dense, Group, H, Meter, Row, Segmented, SettingsChoices, T, V } from "../ui";
import { NotRead } from "./parts";

export function StorageSettings(props: { desk: Desk }) {
  const d = props.desk, { view, save } = d.settings;
  const days = () => (view() ? String(mediaDaysOf(view())) : "");
  const pick = (id: string) => void save(patches.mediaDays(Number(id)));
  const label = (n: number) => L(`${n} days`, `${n} 天`);
  const disks = () => (d.hub.status()?.hosts ?? []).filter((h) => h.stats?.diskFreeGB !== undefined);
  return (
    <>
      <If when={view()} else={<NotRead settings={d.settings} />}>
        <If when={dense()} else={
          <Group title={L("Keep images for", "图片保留")} foot={L("How long screenshots and images in the chat are kept. They’re deleted when they expire.", "聊天里的截图和图片保存多久，过期后自动删除。")}>
            <SettingsChoices choices={MEDIA_DAYS.map((n) => ({ id: String(n), label: label(n), testID: `media-days-${n}` }))} selected={days()} onPick={pick} />
          </Group>
        }>
          <V gap={18}>
            <V gap={2}>
              <Big label={L("Screenshots and images in the chat are kept", "聊天里的截图和图片保存")} n={days()} unit={L("days", "天")} />
              <T c={colors.muted}>{L("Then they are deleted.", "过期后自动删除。")}</T>
            </V>
            <Segmented fill label={L("Keep images for", "图片保留")} options={MEDIA_DAYS.map((n) => ({ value: String(n), label: label(n), testID: `media-days-${n}` }))} value={days()} onChange={pick} />
          </V>
        </If>
      </If>
      <If when={disks().length}>
        <Group title={L("Disks of the machines", "机器上的磁盘")}>
          <Each of={disks()} key={(h) => h.host}>
            {(h) => {
              const free = () => h().stats!.diskFreePct, gb = () => L(`${Math.round(h().stats!.diskFreeGB!)} GB free`, `剩 ${Math.round(h().stats!.diskFreeGB!)} GB`);
              const meter = () => <If when={free() !== undefined}><Meter pct={100 - free()!} tone={free()! < 10 ? "warn" : undefined} label={L(`Disk of ${h().host}, ${Math.round(100 - free()!)}% used`, `${h().host} 的磁盘，已用 ${Math.round(100 - free()!)}%`)} /></If>;
              return <Row testID={`disk-${h().host}`} label={[h().host, gb()].join(L(", ", "，"))} go onPress={() => d.open({ name: "host", host: h().host })}
                title={<If when={dense()} else={<V gap={7}><H gap={10}><T t="row" lines={1} style={{ flex: 1 }}>{h().host}</T><T t="subh" c={colors.muted} num>{gb()}</T></H>{meter()}</V>}>
                  <H gap={14}><T t="row" lines={1} style={{ width: 110 }}>{h().host}</T><V style={{ flex: 1 }}>{meter()}</V><T t="subh" c={colors.muted} num align="right" style={{ minWidth: 92 }}>{gb()}</T></H>
                </If>} />;
            }}
          </Each>
        </Group>
      </If>
    </>
  );
}
