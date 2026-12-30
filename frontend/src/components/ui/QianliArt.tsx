import { useState, type CSSProperties, type ReactNode } from 'react';
import type { BuildingKind } from '../../api/protocol';
import { useGame } from '../../state/GameContext';
import { QIANLI_THEME } from '../../theme';
import type { PageKey } from '../../state/usePage';
import buildingArt from '../../assets/qianli/buildings.webp';
import detailArt from '../../assets/qianli/details.webp';
import icons from '../../assets/qianli/icons.webp';

const buildings: Record<BuildingKind, number> = {
  farm: 0, lumber_mill: 1, quarry: 2, iron_mine: 3,
  house: 4, government: 5, warehouse: 6, academy: 7,
  tavern: 8, post_station: 9, barracks: 10, parade_ground: 11,
  wall: 12, arrow_tower: 13, beacon: 14,
};

const nav: Record<PageKey, number> = {
  overview: 8, map: 9, city: 10, army: 11,
  growth: 12, intel: 13, agent: 14, starTower: 15,
};

const resources = {
  gold: 0, wood: 1, food: 2, stone: 3, iron: 4, population: 5, deploy: 6, defense: 7,
};

interface ArtworkProps {
  source: string;
  index: number;
  type: string;
  fallback?: ReactNode;
  preview?: boolean;
}

function Artwork({ source, index, type, fallback, preview }: ArtworkProps) {
  const [ready, setReady] = useState(false);
  const active = useGame().session.theme.theme === QIANLI_THEME.id;
  if (!active && !preview) return fallback ?? null;
  const positioning = {
    '--art-left': `${-100 * (index % 4)}%`,
    '--art-top': `${-100 * Math.floor(index / 4)}%`,
  } as CSSProperties;
  return (
    <>
      <span className={`qianli-art qianli-art--${type}`} data-ready={ready ? 'true' : undefined} aria-hidden="true">
        <img src={source} alt="" style={positioning} decoding="async" onLoad={() => setReady(true)} onError={() => setReady(false)} />
      </span>
      {fallback ? <span className="qianli-art-fallback">{fallback}</span> : null}
    </>
  );
}

export function QianliBuilding({ kind, fallback, queue, preview }: {
  kind: BuildingKind;
  fallback?: ReactNode;
  queue?: boolean;
  preview?: boolean;
}) {
  return <Artwork source={buildingArt} index={buildings[kind]} type={queue ? 'queue' : 'building'} fallback={fallback} preview={preview} />;
}

export function QianliBuildingDetail({ kind }: { kind: BuildingKind }) {
  return <Artwork source={detailArt} index={buildings[kind]} type="detail" />;
}

export function QianliNavIcon({ page, fallback }: { page: PageKey; fallback: ReactNode }) {
  return <Artwork source={icons} index={nav[page]} type="nav" fallback={fallback} />;
}

export function QianliResourceIcon({ resource }: { resource: keyof typeof resources }) {
  return <Artwork source={icons} index={resources[resource]} type="resource" />;
}
