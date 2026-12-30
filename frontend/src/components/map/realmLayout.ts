import type { FixedCityView } from '../../api/protocol';
import { isOwnFixedCity } from '../../state/fixedCities';

export interface Camera { x: number; y: number; zoom: number }
export const home: Camera = { x: 0, y: 0, zoom: 1 };
export const clamp = (n: number, limit: number) => Math.max(-limit, Math.min(limit, n));

interface Box { x: number; y: number; w: number; h: number }
const overlaps = (a: Box, b: Box) =>
  Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < (a.h + b.h) / 2;

// 沿同心环寻找最近的空位。位置在缩放后的图纸坐标系中计算，平移时城标不会跳动。
function place(box: Box, used: Box[], width: number, height: number) {
  for (let r = 0; r < Math.max(width, height); r += 6) {
    const samples = Math.max(1, r);
    for (let i = 0; i < samples; i++) {
      const angle = 2 * Math.PI * i / samples;
      const x = box.x + r * Math.cos(angle);
      const y = box.y + r * Math.sin(angle);
      if (Math.abs(x) > (width - box.w)/2 || Math.abs(y) > (height - box.h)/2) continue;
      const candidate = { ...box, x, y };
      if (!used.some(other => overlaps(other, candidate))) return candidate;
    }
  }
  return box;
}

export function realmScale(width: number, height: number, zoom: number) {
  return Math.max(0, Math.min(width - 66*zoom, height - 68*zoom)) / 900;
}

export function layoutRealm(cities: FixedCityView[], account: string | null, width: number, height: number, zoom: number,
  english: boolean, gains: Map<number, FixedCityView>) {
  const scale = realmScale(width, height, zoom);
  const used: Box[] = [];
  const compact = Math.min(width, height) < 570;
  const score = (c: FixedCityView) => Number(gains.has(c.id))*10 +
    Number(isOwnFixedCity(c, account))*5 + c.tier.length;
  return [...cities].sort((a,b) => score(b) - score(a)).map((city, index) => {
    const mine = isOwnFixedCity(city, account);
    const label = !compact || index < 6 || (city.tier.length >= 2 && index < 12);
    const w = label ? (english ? 88 : 54) : 30;
    const h = label ? (compact ? 51 : 63) : 32;
    const ax = (city.x - 500)*scale;
    const ay = (city.y - 500)*scale;
    const pos = place({ x: ax, y: ay, w, h }, used, width, height);
    used.push(pos);
    return { ...pos, ax, ay, city, mine, label, index };
  });
}
