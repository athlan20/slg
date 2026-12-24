/** 顶栏警报胶囊：NPC 来袭（红色闪烁倒计时，点开来袭提醒）/ 断粮倒计时 / 免战倒计时；没有就不显示。
 *  1024–1239 隐藏断粮 / 免战胶囊（总览军情里有），< 1024 整组隐藏（docs 第 3 节断点）。
 */

import type { CityRefView, CityView, NpcAttackWarningPushData } from '../../api/protocol';
import { formatDurationText } from '../../api/format';
import { useCopy } from '../../i18n/bundle';
import { useNow } from '../../state/useNow';
import { getLang } from '../../i18n/lang';
import { factionAlertText } from '../map/factionAlert';
import { formatWarningCityLabel } from '../warningTarget';

interface AlertPillsProps {
  city: CityView | null;
  cities?: readonly CityRefView[];
  incoming: NpcAttackWarningPushData[];
  onOpenWarning: () => void;
}

const pill = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11.5px]';

export function AlertPills({ city, cities, incoming, onOpenWarning }: AlertPillsProps) {
  const copy = useCopy();
  const { COPY, ALLIANCE_COPY, STARVE_COPY, TOP_COPY, EXTRA_MAP, EXTRA_STATE } = copy;
  const truceDeadline = city?.truceUntil ? Date.parse(city.truceUntil) : NaN;
  const itemTruceDeadline = city?.itemTruceUntil ? Date.parse(city.itemTruceUntil) : NaN;
  const starveAt = city?.starveAt ?? null;
  const mutinyNextAt = city?.mutinyNextAt ?? null;
  const active = incoming.length > 0 || Number.isFinite(truceDeadline) || Number.isFinite(itemTruceDeadline) || starveAt !== null || mutinyNextAt !== null;
  const now = useNow(active);

  const first = incoming[0];
  const truceLeft = Number.isFinite(truceDeadline) ? truceDeadline - now : 0;
  const itemTruceLeft = Number.isFinite(itemTruceDeadline) ? itemTruceDeadline - now : 0;
  const leadMs = 3_600_000 / Math.max(1, city?.timeScale ?? 1);
  let starve: string | null = null;
  if (mutinyNextAt !== null) {
    starve = STARVE_COPY.starving(formatDurationText(Math.max(0, Math.ceil((Date.parse(mutinyNextAt) - now) / 1000))));
  } else if (starveAt !== null && Date.parse(starveAt) - now <= leadMs) {
    starve = STARVE_COPY.soon(formatDurationText(Math.max(0, Math.ceil((Date.parse(starveAt) - now) / 1000))));
  }

  return (
    <div role="导航-警报" className="flex shrink-0 items-center gap-1.5 max-lg:hidden">
      {first ? (
        <button
          type="button"
          role="警报-NPC来袭"
          title={
            first.siege
              ? EXTRA_MAP.faction.siege.warningTitle(getLang() === 'en' ? first.siege.faction.nameEn : first.siege.faction.name)
              : first.faction
                ? EXTRA_MAP.faction.siege.raidTitle(getLang() === 'en' ? first.faction.nameEn : first.faction.name)
                : first.rally
                  ? ALLIANCE_COPY.rally.warningBanner(first.rally.allianceName, first.rally.memberCount)
                  : first.attacker
                ? COPY.npcWarning.titlePlayer
                : COPY.npcWarning.title
          }
          onClick={onOpenWarning}
          className={`${pill} animate-pulse cursor-pointer border-st-error bg-st-error/10 text-st-error`}
        >
          ⚠ {(() => {
            const target = first.target === 'city'
              ? formatWarningCityLabel(first, cities, EXTRA_STATE.event.playerTargetCity)
              : `(${first.x},${first.y})`;
            return factionAlertText(first, EXTRA_MAP.faction.siege, target)
              ?? (first.rally
                ? ALLIANCE_COPY.rally.pillLabel(first.rally.memberCount, target)
                : (first.attacker ? TOP_COPY.alertPlayer : TOP_COPY.alertNpc)(target));
          })()}
          {incoming.length > 1 ? ` ×${incoming.length}` : ''}
          <b className="font-mono tabular-nums">{formatDurationText(Math.max(0, Math.ceil((Date.parse(first.arriveAt) - now) / 1000)))}</b>
        </button>
      ) : null}
      {starve ? (
        <span role="警报-断粮" title={STARVE_COPY.hint} className={`${pill} border-warn text-warn max-xl:hidden`}>
          {starve}
        </span>
      ) : null}
      {truceLeft > 0 ? (
        <span role="警报-免战" title={COPY.topbar.truceHint} className={`${pill} border-line bg-panel-2 text-ok max-xl:hidden`}>
          {TOP_COPY.alertTruce(formatDurationText(Math.ceil(truceLeft / 1000)))}
        </span>
      ) : null}
      {itemTruceLeft > 0 ? (
        <span role="警报-免战牌" title={COPY.topbar.itemTruceHint} className={`${pill} border-accent-dim bg-accent-soft text-accent max-xl:hidden`}>
          {TOP_COPY.alertItemTruce(formatDurationText(Math.ceil(itemTruceLeft / 1000)))}
        </span>
      ) : null}
    </div>
  );
}
