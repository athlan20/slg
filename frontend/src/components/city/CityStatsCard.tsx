/** 城池概况（城池页左下，只读）：五种资源的存量 / 上限与每小时净产、人口、在外部队、守城加成。
 *  建造 / 升级前看一眼就知道缺什么、仓满没有。 */

import { type Resources } from '../../api/protocol';
import { compactNumber, formatClock, formatDurationText } from '../../api/format';
import { useCopy } from '../../i18n/bundle';
import type { CityView } from '../../api/protocol';
import { Card } from '../ui/Card';
import { QianliResourceIcon } from '../ui/QianliArt';
import { PagedList } from '../ui/PagedList';
import { useGame } from '../../state/GameContext';
import { ChatShareButton } from '../chat/ChatShareButton';
import { cityShareLabel } from '../chat/chatText';
import { tName } from '../../i18n/names';
import { famousEffectText } from '../famousEffectText';
import { StratagemCityNote } from '../stratagem/StratagemCityNote';
import { useNow } from '../../state/useNow';

export function CityStatsCard({ city }: { city: CityView | null }) {
  const copy = useCopy();
  const { CITY_PAGE_COPY, CITY_COPY, DEFENSE_COPY, RESOURCE_LABEL, CHAT_COPY, LUOYANG_COPY } = copy;
  const { session } = useGame();
  const ref = city ? session.cityList.cities.find((item) => item.id === city.id) : undefined;
  const now = useNow(city?.famousExpiresAt != null);
  /** 名城任期（v111，AISLG-259）：到期后该城重归无主，城池页显示剩余时间 */
  const famousTenureLeft = city?.famousExpiresAt
    ? formatDurationText(Math.max(0, Math.floor((Date.parse(city.famousExpiresAt) - now) / 1000)))
    : null;
  const shareable = ref !== undefined && ref.x !== null && ref.y !== null;
  // 资源遍历顺序来自文案包的资源键（各语言一致）
  const KEYS = Object.keys(RESOURCE_LABEL) as Array<keyof Resources>;
  const tiles: Array<{ key: string; icon?: Parameters<typeof QianliResourceIcon>[0]['resource']; label: string; value: string; sub: string; warn?: boolean }> = [];
  if (city) {
    for (const key of KEYS) {
      const cap = city.storage[key];
      const percent = cap > 0 ? Math.floor((city.resources[key] / cap) * 100) : 0;
      const net = Math.round(key === 'food' ? city.production.food - city.armyFoodUsePerHour : city.production[key]);
      tiles.push({
        key,
        icon: key,
        label: RESOURCE_LABEL[key],
        value: `${compactNumber(city.resources[key])} / ${compactNumber(cap)}`,
        sub: `${net >= 0 ? '+' : ''}${net}/h · ${percent}%`,
        warn: net < 0 || (key !== 'gold' && percent >= 90),
      });
    }
    tiles.push(
      { key: 'pop', icon: 'population', label: CITY_PAGE_COPY.statPopulation, value: `${compactNumber(city.population.current)} / ${compactNumber(city.population.cap)}`, sub: `+${city.population.growthPerHour}/h` },
      { key: 'deploy', icon: 'deploy', label: CITY_PAGE_COPY.statDeploy, value: `${city.deploy.count} / ${city.deploy.limit}`, sub: CITY_PAGE_COPY.statDeploySub },
      { key: 'def', icon: 'defense', label: CITY_PAGE_COPY.statDefense, value: `+${city.defenseBonus}%`, sub: CITY_PAGE_COPY.statDefenseSub },
    );
    // v76（AISLG-197）：城池称号与账号爵位
    tiles.push({
      key: 'nobility',
      label: CITY_COPY.nobility.label,
      value: CITY_COPY.nobility.meta(city.title, city.nobility.name),
      sub: session.nobility.state ? CITY_COPY.nobility.salary(session.nobility.state.salaryGold) : CITY_COPY.nobility.noNobility,
    });
    if (city.luoyangBonusPercent > 0) {
      tiles.push({
        key: 'luoyang',
        label: LUOYANG_COPY.title,
        value: `+${city.luoyangBonusPercent}%`,
        sub: LUOYANG_COPY.bonus(city.luoyangBonusPercent),
      });
    }
    // v74（AISLG-194）：城池概况也列出谁在协防、带了多少兵
    if (city.assistIn.length > 0) {
      tiles.push({
        key: 'assist',
        label: DEFENSE_COPY.assist.title,
        value: DEFENSE_COPY.assist.meta(city.assistIn.length, city.assistCap),
        sub: city.assistIn.map((item) => `${tName(item.username)}（${item.fromCityName}）`).join(' · '),
      });
    }
  }
  // 每行 4 格，分页：高度不够时翻页，不裁切
  const rows: Array<typeof tiles> = [];
  for (let i = 0; i < tiles.length; i += 4) {
    rows.push(tiles.slice(i, i + 4));
  }
  return (
    <Card
      role="城池页-概况"
      title={CITY_PAGE_COPY.statsTitle}
      actions={
        city ? (
          <ChatShareButton
            role="城池页-概况-分享按钮"
            label={CHAT_COPY.share.city}
            disabled={!shareable}
            onClick={() =>
              session.chat.shareDraft({
                card: { kind: 'city', cityId: city.id },
                label: cityShareLabel(tName(city.name), ref?.x ?? 0, ref?.y ?? 0),
              })
            }
          />
        ) : null
      }
    >
      {city && session.nobility.state ? (
        <div role="城池页-概况-爵位" className="mb-1.5 flex items-center gap-2 text-[11.5px] text-dim">
          <span>
            {CITY_COPY.nobility.meta(city.title, city.nobility.name)} · {CITY_COPY.nobility.salary(session.nobility.state.salaryGold)}
          </span>
          {session.nobility.state.claimable ? (
            <button
              type="button"
              role="城池页-概况-领俸禄"
              disabled={session.nobility.busy}
              onClick={() => void session.nobility.claim()}
              className="cursor-pointer rounded border border-gold/60 px-1.5 py-0.5 text-gold disabled:cursor-not-allowed disabled:opacity-50"
            >
              {CITY_COPY.nobility.claim}
            </button>
          ) : (
            <span className="text-faint">
              {session.nobility.state.index === 0 ? CITY_COPY.nobility.noNobility : CITY_COPY.nobility.claimed}
            </span>
          )}
          {session.nobility.error ? <span className="text-st-error">{session.nobility.error}</span> : null}
        </div>
      ) : null}
      {city?.famousName && city.famousEffect ? (
        <p role="城池页-概况-名城效果" className="mb-1.5 truncate rounded border border-gold/50 px-2 py-0.5 text-[11.5px] text-gold">
          {CITY_COPY.famous.title(tName(city.famousName))} · {CITY_COPY.famous.effectRow(famousEffectText(city.famousEffect, CITY_COPY.famous.effect, RESOURCE_LABEL))}
        </p>
      ) : null}
      {famousTenureLeft ? (
        <p
          role="城池页-概况-名城任期"
          className="mb-1.5 truncate rounded border border-gold/40 px-2 py-0.5 text-[11.5px] text-gold"
          title={CITY_COPY.famous.tenureRow(formatClock(city?.famousExpiresAt as string))}
        >
          {CITY_COPY.famous.tenureRemaining(famousTenureLeft)}
        </p>
      ) : null}
      {city ? <StratagemCityNote city={city} /> : null}
      <PagedList
        role="城池页-概况-列表"
        items={rows}
        keyOf={(_, index) => index}
        gap={6}
        gapClass="gap-1.5"
        renderRow={(row) => (
          <div className="grid grid-cols-4 gap-1.5">
            {row.map((tile) => (
              <div key={tile.key} className="qianli-resource-slot min-w-0 rounded-[5px] border border-line-soft bg-panel-2 px-2 py-0.5">
                {tile.icon ? <QianliResourceIcon resource={tile.icon} /> : null}
                <span className="block text-[10.5px] text-faint">{tile.label}</span>
                <b className="block truncate font-mono text-[12.5px] font-medium tabular-nums" title={tile.value}>
                  {tile.value}
                </b>
                <span className={`block truncate font-mono text-[10.5px] compact:hidden ${tile.warn ? 'text-warn' : 'text-faint'}`}>{tile.sub}</span>
              </div>
            ))}
          </div>
        )}
      />
    </Card>
  );
}
