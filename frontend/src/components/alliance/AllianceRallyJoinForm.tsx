/** 加入集结的紧凑表单（AISLG-348）：选择出发城（默认当前选中城）、填兵力、仅发起人可选带武将。 */

import { useState } from 'react';
import { TROOP_KINDS, type CityView, type TroopKind } from '../../api/protocol';
import { useCopy } from '../../i18n/bundle';

interface AllianceRallyJoinFormProps {
  rallyId: string;
  isCreator: boolean;
  city: CityView | null;
  busy: boolean;
  onSubmit: (troops: Partial<Record<TroopKind, number>>, cityId?: string) => Promise<boolean>;
  onCancel: () => void;
}

export function AllianceRallyJoinForm({
  isCreator,
  city,
  busy,
  onSubmit,
  onCancel,
}: AllianceRallyJoinFormProps) {
  const { ALLIANCE_COPY, TROOP_LABEL } = useCopy();
  const R = ALLIANCE_COPY.rally;
  const [counts, setCounts] = useState<Partial<Record<TroopKind, number>>>({});
  const available = TROOP_KINDS.filter((kind) => (city?.army?.[kind] ?? 0) > 0);
  const totalSelected = available.reduce((sum, kind) => sum + (counts[kind] ?? 0), 0);

  const handleJoin = async () => {
    const troops: Partial<Record<TroopKind, number>> = {};
    for (const kind of available) {
      const n = Math.max(0, Math.floor(counts[kind] ?? 0));
      if (n > 0) troops[kind] = n;
    }
    if (Object.keys(troops).length === 0) return;
    const ok = await onSubmit(troops, city?.id);
    if (ok) onCancel();
  };

  return (
    <div role="集结加入表单" className="mt-2 flex flex-col gap-1.5 rounded border border-line-soft bg-panel-2 p-2">
      <p className="text-[11px] text-dim">
        {R.joinOrigin(city?.name ?? '—')}
        {isCreator ? '' : ` · ${R.noHeroForMember}`}
      </p>
      {available.length === 0 ? (
        <p className="text-[11.5px] text-warn">{R.noTroops}</p>
      ) : (
        <div role="集结加入表单-兵种列表" className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
          {available.map((kind) => {
            const max = city?.army?.[kind] ?? 0;
            const val = counts[kind] ?? 0;
            return (
              <label key={kind} className="flex items-center justify-between gap-1 rounded border border-line-soft bg-panel px-1.5 py-1 text-[11px]">
                <span className="truncate text-fg" title={`${TROOP_LABEL[kind].name} (${max})`}>
                  {TROOP_LABEL[kind].short}
                </span>
                <input
                  type="number"
                  min={0}
                  max={max}
                  value={val === 0 ? '' : val}
                  placeholder={`0/${max}`}
                  onChange={(e) => {
                    const n = Math.max(0, Math.min(max, Math.floor(Number(e.target.value) || 0)));
                    setCounts((prev) => ({ ...prev, [kind]: n }));
                  }}
                  className="w-16 rounded border border-line bg-bg px-1 py-0.5 text-right font-mono text-[11px] text-fg"
                />
              </label>
            );
          })}
        </div>
      )}
      <div role="集结加入表单-操作" className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          role="集结加入表单-取消"
          disabled={busy}
          onClick={onCancel}
          className="cursor-pointer rounded border border-line px-2 py-0.5 text-[11.5px] text-dim hover:text-fg disabled:opacity-40"
        >
          {R.cancel}
        </button>
        <button
          type="button"
          role="集结加入表单-确认"
          disabled={busy || totalSelected <= 0}
          onClick={() => void handleJoin()}
          className="btn px-2.5 py-0.5 text-[11.5px] disabled:opacity-40"
        >
          {R.confirmJoin(totalSelected)}
        </button>
      </div>
    </div>
  );
}
