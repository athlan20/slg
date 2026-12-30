import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FixedCityView } from '../../api/protocol';
import { useCopy } from '../../i18n/bundle';
import { getLang } from '../../i18n/lang';
import { tName } from '../../i18n/names';
import { useGame } from '../../state/GameContext';
import { mineFixedCityCount, isOwnFixedCity } from '../../state/fixedCities';
import { useMapJump } from '../chat/useMapJump';
import { FixedCityPanel } from './FixedCityPanel';
import { FixedCityTierTip } from './FixedCityTierTip';
import { clamp, layoutRealm, realmScale } from './realmLayout';
import { RealmTower } from './RealmTower';
import { useRealmCamera } from './useRealmCamera';
import './realm.css';

interface Props {
  cities: FixedCityView[];
  accountId: string | null;
}

export function RealmEntry({ cities, accountId }: Props) {
  const [open, setOpen] = useState(false);
  const F = useCopy().EXTRA_MAP.fixedCity;
  const { captures } = useGame().session.cityList;
  const count = mineFixedCityCount(cities, accountId);
  return <>
    <button type="button" role="世界地图视图-固定城池开关" className="realm-entry"
      title={F.realm.title} aria-label={`${F.realm.title} ${count}/${cities.length}`}
      aria-expanded={open} onClick={() => setOpen(true)}>
      ⚑ <b key={[...captures.keys()].join()} className={captures.size ? 'realm-flash' : ''}>{count}/{cities.length}</b>
    </button>
    {open && createPortal(<RealmDialog cities={cities} accountId={accountId} close={() => setOpen(false)}/>, document.body)}
  </>;
}

function RealmDialog({ cities, accountId, close }: Props & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [opening, setOpening] = useState(true);
  const [list, setList] = useState(false);
  const [selected, select] = useState<number>();
  const { captures, acknowledgeCaptures, cities: owned } = useGame().session.cityList;
  const [gains, setGains] = useState(() => captures);
  const { ref, size, camera, change, handlers, dragged, reset } = useRealmCamera();
  const jump = useMapJump();
  const F = useCopy().EXTRA_MAP.fixedCity;
  const R = F.realm;
  const english = getLang() === 'en';
  const width = size.width*camera.zoom;
  const height = size.height*camera.zoom;
  const main = owned.find(c => c.isMain);
  const mx = main?.x;
  const my = main?.y;
  const scale = realmScale(width, height, camera.zoom);
  // 原图以中央 900 格为基准，边缘主城的星标留在图纸内，不参与城楼避让。
  const capital = mx != null && my != null && width >= 20 && height >= 20 ? {
    left: width/2 + clamp((mx - 500)*scale, width/2 - 10),
    top: height/2 + clamp((my - 500)*scale, height/2 - 10),
  } : null;
  const markers = useMemo(() => width && height
    ? layoutRealm(cities, accountId, width, height, camera.zoom, english, gains) : [],
    [cities, accountId, width, height, camera.zoom, english, gains]);
  const gained = cities.filter(c => gains.has(c.id) && isOwnFixedCity(c,accountId));
  const chosen = cities.find(c => c.id === selected);
  const owner = (c: FixedCityView) => isOwnFixedCity(c, accountId) ? F.ownerYou :
    c.ownerId === null ? F.ownerNpc : c.ownerName ?? F.ownerUnknown;

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const timer = setTimeout(() => setOpening(false), 1600);
    return () => {
      clearTimeout(timer);
      el.close();
    };
  }, []);
  useEffect(() => {
    if (list || !captures.size || !width) return;
    setGains(captures);
    if (camera.zoom > 1) reset();
    acknowledgeCaptures(captures);
  }, [captures, acknowledgeCaptures, list, width]);
  useEffect(() => {
    if (!gains.size) return;
    const timer = setTimeout(() => setGains(new Map()), 3400);
    return () => clearTimeout(timer);
  }, [gains]);

  return <dialog ref={dialog} className="realm" data-opening={opening} aria-label={R.title}
    onCancel={close} onKeyDown={e => e.stopPropagation()}>
    <header role="天下大势-题签">
      <h2>{R.title}</h2>
      <span>{F.panelMeta(mineFixedCityCount(cities, accountId), cities.length)}</span>
      <nav role="天下大势-视图">
        <button aria-pressed={!list} onClick={() => setList(false)}>{R.map}</button>
        <button aria-pressed={list} onClick={() => setList(true)}>{R.list}</button>
      </nav>
      <button aria-label={R.close} onClick={close}>×</button>
    </header>
    <div role="天下大势-山河" className="realm-field" ref={ref} {...handlers}
      inert={list} onClick={e => { if (!dragged.current && e.target === e.currentTarget) select(undefined); }}>
      <div role="天下大势-图纸" className="realm-paper" style={{
        width, height, left: '50%', top: '50%', transform: `translate(${camera.x-width/2}px,${camera.y-height/2}px)`,
      }}>
        <svg className="realm-lines" width={width} height={height} aria-hidden="true">
          <g transform={`translate(${width/2} ${height/2})`}>
            {markers.map(({ ax, ay, x, y, city }) => city.id === selected && Math.hypot(x-ax,y-ay) > 12 &&
              <g key={city.id}><line x1={ax} y1={ay} x2={x} y2={y} stroke="#8a301c" strokeWidth="1.5" strokeDasharray="4 3"/>
                <circle cx={ax} cy={ay} r="4" fill="#8a301c" stroke="#fff1bc"/></g>)}
          </g>
        </svg>
        {capital && <span className="realm-capital" role="img" aria-label={R.capital} style={capital}>★</span>}
        {markers.map(({ x,y,w,h,city,mine,label,index }) => {
          const old = mine ? gains.get(city.id) : undefined;
          const title = F.flagTitle(tName(city.name), owner(city));
          return <button key={city.id} role={`天下大势-城池-${city.name}`} title={title} aria-label={title}
            aria-pressed={selected === city.id} data-mine={mine} data-new={!!old}
            className="realm-city" style={{ left: width/2+x, top: height/2+y, width:w, height:h,
              animationDelay: index*22+'ms' }}
            onClick={e => { if (!e.detail || !dragged.current) select(city.id); }}>
            <RealmTower key={old ? 'gain' : 'normal'} city={city} mine={mine} old={old}/>
            {label && <span>{tName(city.name)}</span>}
          </button>;
        })}
      </div>
    </div>
    {list && <div role="天下大势-列表" className="realm-list">
      <FixedCityPanel cities={cities} accountId={accountId} onPick={close}/>
    </div>}
    {!list && chosen && <aside role="天下大势-城池详情">
      <div role="天下大势-城池等级" className="flex flex-none items-center gap-1">
        <strong>{tName(chosen.name)} · {chosen.tier}</strong>
        <FixedCityTierTip
          cityName={tName(chosen.name)}
          tier={chosen.tier}
          triggerRole="天下大势-城池等级说明图标"
          popRole="天下大势-城池等级说明浮窗"
        />
      </div>
      <span>{F.ownerRow(owner(chosen))} ({chosen.x},{chosen.y})</span>
      <button onClick={() => { close(); jump(chosen.x,chosen.y); }}>{R.go} ↗</button>
      <button aria-label={R.close} onClick={() => select(undefined)}>×</button>
    </aside>}
    {!list && gained.length > 0 && <output>{R.gained} · {gained.map(c => tName(c.name)).join('、')}</output>}
    <footer role="天下大势-图例">
      <span>⚑ {F.ownerYou}</span><span>⚑ {R.other}</span><span>⚑ {F.ownerNpc}</span>
      {!list && capital && <span className="realm-capital-key"><b aria-hidden="true">★</b> {R.capital}</span>}
      <nav role="天下大势-缩放" hidden={list}>
        <button aria-label={R.smaller} onClick={() => change(0.75)}>−</button>
        <button onClick={reset}>{R.fit}</button>
        <button aria-label={R.larger} onClick={() => change(4/3)}>＋</button>
      </nav>
    </footer>
  </dialog>;
}
