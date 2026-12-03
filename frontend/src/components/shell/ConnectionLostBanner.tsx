/** 自动重连连续失败后的提示条（AISLG-283）：停止自动重连，由用户点「重试」重新计数。 */

import { useCopy } from '../../i18n/bundle';

export function ConnectionLostBanner({ onRetry }: { onRetry: () => void }) {
  const { COPY } = useCopy();
  return (
    <div
      role="连接失败提示"
      className="fixed left-1/2 top-3 z-50 flex -translate-x-1/2 items-center gap-3 rounded border border-st-error bg-panel px-4 py-2 text-[13px] shadow-lg"
    >
      <span role="连接失败文案">
        {COPY.session.reconnectFailedTitle}
      </span>
      <button role="连接失败重试按钮" type="button" className="rounded border border-gold px-3 py-0.5 text-gold" onClick={onRetry}>
        {COPY.session.reconnectRetry}
      </button>
    </div>
  );
}
