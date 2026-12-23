/** 地图目标详情页内嵌「发起集结」表单（AISLG-348）：仅盟主/副盟主可见，支持选择 plunder/occupy 任务并直接创建（可选不带兵当指挥官，或前往联盟面板配兵）。 */

import { useState } from 'react';
import type { RallyTask } from '../../../api/protocol';
import { useCopy } from '../../../i18n/bundle';
import type { AllianceRallySession } from '../../../state/allianceRallySession';

interface RallyCreateFormProps {
  x: number;
  y: number;
  allowOccupy: boolean;
  rallies: AllianceRallySession;
  onCreated: () => void;
}

export function RallyCreateForm({ x, y, allowOccupy, rallies, onCreated }: RallyCreateFormProps) {
  const { ALLIANCE_COPY } = useCopy();
  const R = ALLIANCE_COPY.rally;
  const [task, setTask] = useState<RallyTask>(allowOccupy ? 'occupy' : 'plunder');
  const { busy, error } = rallies;
  const errorText = error
    ? (error.code ? R.errors[error.code] : undefined) ?? error.message ?? R.errors.fallback
    : null;

  const submit = async () => {
    const ok = await rallies.create({ x, y, task: allowOccupy ? task : 'plunder' });
    if (ok) {
      onCreated();
    }
  };

  return (
    <div role="选中详情-发起集结表单" className="flex flex-col gap-2 rounded border border-line-soft bg-panel-2 p-2">
      <p className="text-[11.5px] text-dim">{R.createHint(x, y)}</p>
      <div role="选中详情-集结任务选择" className="flex items-center gap-1.5">
        {allowOccupy ? (
          <button
            type="button"
            role="选中详情-集结任务-占领"
            aria-pressed={task === 'occupy'}
            onClick={() => setTask('occupy')}
            className={`cursor-pointer rounded border px-2 py-0.5 text-[11.5px] ${
              task === 'occupy' ? 'border-accent bg-accent-soft text-accent' : 'border-line text-dim hover:text-fg'
            }`}
          >
            {R.taskLabel.occupy}
          </button>
        ) : null}
        <button
          type="button"
          role="选中详情-集结任务-掠夺"
          aria-pressed={task === 'plunder' || !allowOccupy}
          onClick={() => setTask('plunder')}
          className={`cursor-pointer rounded border px-2 py-0.5 text-[11.5px] ${
            task === 'plunder' || !allowOccupy ? 'border-accent bg-accent-soft text-accent' : 'border-line text-dim hover:text-fg'
          }`}
        >
          {R.taskLabel.plunder}
        </button>
      </div>
      {errorText ? (
        <p role="选中详情-发起集结错误" className="text-[11.5px] text-st-error">
          {errorText}
        </p>
      ) : null}
      <button
        type="button"
        role="选中详情-确认发起集结"
        disabled={busy}
        onClick={() => void submit()}
        className="btn w-full py-1 text-[12px] disabled:opacity-40"
      >
        {R.createSubmit}
      </button>
    </div>
  );
}
