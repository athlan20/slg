import type { FixedCityView } from '../../api/protocol';
import { ownerHue } from '../../state/fixedCities';
import { useCopy } from '../../i18n/bundle';

function Banner({ city, mine, falling = false }: { city: FixedCityView; mine: boolean; falling?: boolean }) {
  const F = useCopy().EXTRA_MAP.fixedCity;
  const hue = city.ownerId ? ownerHue(city.ownerId) : null;
  const color = mine ? '#bd2f20' : hue === null ? '#e0d9bd' : `hsl(${hue} 48% 34%)`;
  const glyph = mine ? F.flagMine : hue === null ? F.flagNpc : [...(city.ownerName ?? '')][0]?.toUpperCase() ?? '?';
  return <g className={falling ? 'realm-fall' : 'realm-rise'}>
    <path d="M29 3 Q39 0 53 5 L49 13 L53 23 Q38 18 29 21Z" fill={color} stroke={mine ? '#ffdb7d' : '#59432f'} />
    <path d="M31 5 Q40 3 50 6 M31 19 Q38 16 50 20" fill="none" stroke="#ffdfa0" />
    <path d="M44 3L49 5L46 13L49 21L44 20Z" opacity=".15" />
    <text x="39" y="16" fontSize="12" fontWeight="bold" textAnchor="middle" fill={hue === null && !mine ? '#504939' : '#fff3c9'}>{glyph}</text>
  </g>;
}

export function RealmTower({ city, mine, old }: { city: FixedCityView; mine: boolean; old?: FixedCityView }) {
  const rank = city.tier.length;
  return <svg viewBox="0 0 56 52" aria-hidden="true" className="realm-tower">
    <path d="M28 33V2" stroke="#422d20" strokeWidth="2"/>
    <circle cx="28" cy="2" r="2" fill="#e6ad4e"/>
    <g stroke="#3e3024" strokeLinejoin="round">
      {rank >= 2 && [3, 39].map(x => <g key={x} transform={`translate(${x} 33)`}>
        <path d="M2 10V1H12V10" fill="#ae7344"/>
        <path d="M0 2L7 -4L14 2Z" fill="#31514b"/>
      </g>)}
      {Array.from({ length: rank === 4 ? 3 : rank === 3 ? 2 : 1 }, (_, i) =>
        <g key={i} transform={`translate(28 ${36 - i*6}) scale(${1 - i*.18})`}>
          <path d="M-12 6V-2H12V6" fill="#aa4d2b"/>
          <path d="M-8 5V0M-3 5V0M3 5V0M8 5V0" stroke="#ffda87" strokeWidth="2"/>
          <path d="M-19 -3Q-12 0 -6 -6H6Q12 0 19 -3L15 0H-15Z" fill={rank === 4 ? '#e6a239' : '#21413f'}/>
        </g>)}
      <path d="M5 51L8 40H13V43H18V40H23V43H33V40H38V43H43V40H48L51 51Z" fill={mine ? '#c08249' : '#a39676'}/>
      <path d="M23 51V48A5 5 0 0 1 33 48V51" fill="#38271c"/>
    </g>
    {old && <Banner city={old} mine={false} falling />}
    <Banner city={city} mine={mine}/>
  </svg>;
}
