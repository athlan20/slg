// 展示称号小标签（v119，AISLG-271）：挂在名字后面的「〔第 N 季·力量榜冠军〕」。
// 后端下发的是称号原文（中文，「第 1 赛季·力量榜冠军」/「第 1 赛季·模型冠军」），
// 英文界面按 i18n/names.ts 的同一套榜名 / 名次对照翻译（与名人堂「我的荣誉」共用）。
// 窄屏（< lg 断点）放不下全称时只留名次两个字（冠军 / 亚军 / 季军），鼠标悬停看全称。

import { getLang } from '../../i18n/lang';
import { tName } from '../../i18n/names';

const RANK_ZH = ['冠军', '亚军', '季军'] as const;
const RANK_EN: Record<string, string> = { 冠军: 'Champion', 亚军: 'Runner-up', 季军: 'Third Place' };

/** 称号原文里以哪个名次结尾（模型冠军 / 探索榜冠军都算冠军）；没有名次后缀（如洛阳之主）为 null */
function rankOf(title: string): string | null {
  return RANK_ZH.find((rank) => title.endsWith(rank)) ?? null;
}

/** 全称：「第 1 赛季·力量榜冠军」→「〔第 1 季·力量榜冠军〕」；英文界面用对应英文称号 */
export function honorTagFull(title: string): string {
  if (getLang() === 'en') {
    return `〔${tName(title)}〕`;
  }
  return `〔${title.replace(/^(第 \d+ )赛季·/, '$1季·')}〕`;
}

/** 窄屏短称：只留「冠军 / 亚军 / 季军」两个字；没有名次后缀的称号照旧显示全称 */
export function honorTagShort(title: string): string {
  const rank = rankOf(title);
  if (!rank) {
    return honorTagFull(title);
  }
  return `〔${getLang() === 'en' ? RANK_EN[rank] : rank}〕`;
}

interface HonorTagProps {
  /** 后端称号原文；null = 不显示（没有称号的账号界面上不留任何标签） */
  title: string | null;
  /** role 定位值（静态中文，不随界面语言变） */
  role: string;
  className?: string;
}

export function HonorTag({ title, role, className = '' }: HonorTagProps) {
  if (!title) {
    return null;
  }
  const full = honorTagFull(title);
  return (
    <span
      role={role}
      title={full}
      className={`shrink-0 whitespace-nowrap rounded border border-gold/40 px-1 text-[10px] leading-4 text-gold ${className}`}
    >
      <span className="max-lg:hidden">{full}</span>
      <span className="hidden max-lg:inline">{honorTagShort(title)}</span>
    </span>
  );
}

/** 名字的颜色类：有冠军称号的账号在聊天 / 排行榜里显示为金色（v119） */
export function championNameClass(champion: boolean): string {
  return champion ? 'text-champion' : '';
}