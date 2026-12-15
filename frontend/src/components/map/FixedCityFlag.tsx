/** 固定城池的旗（AISLG-316）：画在地图格右上角，占领后由城主接手——本方亮色、他人按账号 id 稳定散列着色、
 *  无主 NPC 金色。旗上再跟一个城主名首字：即使两位城主色相撞在一起（「旗帜重色」），也能从字上分出是谁。
 *  悬浮提示 / 详情 / 50 城列表给完整城主昵称。 */

import type { FixedCityView } from '../../api/protocol';
import { useCopy } from '../../i18n/bundle';
import { tName } from '../../i18n/names';
import { isOwnFixedCity, ownerHue } from '../../state/fixedCities';

interface FixedCityFlagProps {
  fixed: FixedCityView;
  /** 当前账号 id：用于判定「本方持有」与区分他人（网络字段缺 mine 时也能判定） */
  accountId: string | null;
  className?: string;
}

/** 城主名首字（中文取第一个字，英文取首字母大写）；没有名字时用占位 */
function ownerInitial(name: string | null, fallback: string): string {
  const chars = [...(name ?? '').trim()];
  const first = chars[0];
  return first === undefined ? fallback : first.toUpperCase();
}

export function FixedCityFlag({ fixed, accountId, className = '' }: FixedCityFlagProps) {
  const { EXTRA_MAP } = useCopy();
  const F = EXTRA_MAP.fixedCity;
  const own = isOwnFixedCity(fixed, accountId);
  const unowned = fixed.ownerId === null;
  // 无主 / 本方用主题色；他人城主按账号 id 取固定色相（同一账号在任何城上都是同一颜色）
  const hue = own || unowned ? null : ownerHue(fixed.ownerId);
  const style = hue === null ? undefined : { color: `hsl(${hue} 78% 62%)` };
  const ownerLabel = own ? F.ownerYou : unowned ? F.ownerNpc : (fixed.ownerName ?? F.ownerUnknown);
  const glyph = own ? F.flagMine : unowned ? F.flagNpc : ownerInitial(fixed.ownerName, F.flagUnknown);
  return (
    <span
      role="世界地图视野-固定城旗"
      aria-hidden="true"
      title={F.flagTitle(tName(fixed.name), ownerLabel)}
      style={style}
      className={`pointer-events-none absolute right-[4%] top-[4%] flex items-center gap-[1px] font-semibold leading-none text-[clamp(8px,1.4cqw,12px)] ${
        own ? 'text-accent' : unowned ? 'text-gold' : ''
      } ${className}`}
    >
      <span>⚑</span>
      <span className="font-mono text-[clamp(7px,1.15cqw,10px)]">{glyph}</span>
    </span>
  );
}
