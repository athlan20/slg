/** 全局弹窗宿主：离线日报（上线自动弹出 / 手动打开）、NPC 来袭提醒（推送立即弹出，逐条确认；顶栏胶囊可重新打开）、
 *  排行榜（含名人堂，v65）、换季预告（v65）、黄巾之乱详情、公告列表与强提醒公告（AISLG-162）、联盟面板（AISLG-186）、
 *  新手接入弹窗（AISLG-267，自动弹在它们之后）。战报 / 侦察报告弹窗由各自的 Provider 宿主（state/battleReportModal、scoutReportModal）。
 */

import type { LeaderboardKind } from '../../api/protocol';
import { useGame } from '../../state/GameContext';
import { useNav } from '../../state/NavContext';
import { useNewcomerGuide } from '../../state/useNewcomerGuide';
import { LeaderboardModal } from '../LeaderboardModal';
import { AnnouncementModal } from '../announcement/AnnouncementModal';
import { AllianceModal } from '../alliance/AllianceModal';
import { StrongRemindModal } from '../announcement/StrongRemindModal';
import { NpcWarningModal } from '../NpcWarningModal';
import { resolveWarningCity } from '../warningTarget';
import { SeasonWarningModal } from '../season/SeasonWarningModal';
import { OfflineReportModal } from '../OfflineReportModal';
import { YellowTurbanModal } from '../YellowTurbanModal';
import { NewcomerGuideModal } from '../agent/NewcomerGuideModal';
import { StratagemAlertModal } from '../stratagem/StratagemAlertModal';
import { StratagemPanel } from '../stratagem/StratagemPanel';
import { ItemsModal } from '../items/ItemsModal';

interface ModalHostProps {
  leaderboardOpen: boolean;
  leaderboardKind: LeaderboardKind;
  onSelectLeaderboardKind: (kind: LeaderboardKind) => void;
  onCloseLeaderboard: () => void;
  ytOpen: boolean;
  onCloseYt: () => void;
  /** 顶栏胶囊手动重开的来袭提醒 */
  warningOpen: boolean;
  onCloseWarning: () => void;
  /** 新手接入弹窗的手动打开状态（Agent 面板「接入指引」，AISLG-267） */
  guideOpen: boolean;
  onCloseGuide: () => void;
}

export function ModalHost(props: ModalHostProps) {
  const { session, incoming } = useGame();
  const { go } = useNav();
  const { world } = session;
  // 推送刚到的待确认预警优先；否则是玩家点胶囊重开的最近一条
  const pending = session.npcWarnings[0] ?? null;
  const warning = pending ?? (props.warningOpen ? (incoming[0] ?? null) : null);
  const announcements = session.announcements;

  // 新手接入弹窗（AISLG-267）：排在公告、离线日报、来袭预警等自动弹窗之后——它们开着时先不弹
  const autoPopupOpen =
    session.offlineReport !== null ||
    warning !== null ||
    announcements.open ||
    announcements.strongQueue.length > 0 ||
    session.season.warning !== null ||
    session.stratagem.alerts.length > 0 ||
    session.stratagem.panel !== null;
  const guide = useNewcomerGuide({
    accountId: session.account?.accountId ?? null,
    agent: session.agent,
    blocked: autoPopupOpen || session.connection !== 'online',
    manualOpen: props.guideOpen,
  });
  const closeGuide = () => {
    props.onCloseGuide();
    guide.close();
  };

  const dismiss = () => {
    if (pending) {
      session.dismissNpcWarning(pending.attackId);
    } else {
      props.onCloseWarning();
    }
  };

  return (
    <>
      {session.offlineReport ? <OfflineReportModal data={session.offlineReport} onClose={session.closeOfflineReport} /> : null}
      {warning ? (
        <NpcWarningModal
          warning={warning}
          cities={session.cityList.cities}
          onDismiss={dismiss}
          onReinforce={() => {
            if (warning.target === 'city') {
              const targetCityId = resolveWarningCity(warning, session.cityList.cities).cityId;
              if (targetCityId && targetCityId !== session.cityList.activeCityId) {
                void session.switchCity(targetCityId).then(() => go('army'));
              } else {
                go('army');
              }
            } else {
              world.centerOn(warning.x, warning.y);
              world.selectTile(warning.x, warning.y);
              go('map');
            }
            dismiss();
          }}
        />
      ) : null}
      {props.leaderboardOpen ? (
        <LeaderboardModal
          view={session.leaderboard}
          loading={session.leaderboardLoading}
          onClose={props.onCloseLeaderboard}
          onSelectKind={props.onSelectLeaderboardKind}
          hall={session.hallOfFame}
          honors={session.season.honors}
          ingotRewards={session.season.ingotRewards}
          alliance={session.alliance}
          season={session.season.info}
        />
      ) : null}
      {props.ytOpen ? <YellowTurbanModal state={session.yellowTurban.state} world={world} onClose={props.onCloseYt} /> : null}
      {/* v86（AISLG-211）：施计弹窗（地图 / 武将卡 / 行军列表 / 来袭预警共用）与被施计警报 */}
      {session.stratagem.panel ? <StratagemPanel /> : null}
      {session.stratagem.alerts.length > 0 ? (
        <StratagemAlertModal data={session.stratagem.alerts[0]} onDismiss={session.stratagem.dismissAlert} />
      ) : null}
      {/* v90（AISLG-222）：背包与商店（账号菜单打开） */}
      {session.items.open ? (
        <ItemsModal
          session={session.items}
          topup={session.topup}
          redeem={session.redeem}
          season={session.season.info}
          counts={session.cityList.items}
          paidCounts={session.cityList.paidCounts}
          gift={session.cityList.gift}
          ingot={session.cityList.ingot}
          agentSlotUntil={session.cityList.agentSlotUntil}
          agentSlotCount={session.cityList.agentSlotCount}
          agentConnLimit={session.cityList.agentConnLimit}
          tradePermitUntil={session.cityList.tradePermitUntil}
          cities={session.cityList.cities}
          activeCityId={session.cityList.activeCityId}
          itemTruceCityId={session.cityList.itemTruceCityId}
          itemTruceUntil={session.cityList.itemTruceUntil}
          itemTruceNextAt={session.cityList.itemTruceNextAt}
          artisanOrderDaily={session.cityList.artisanOrderDaily}
          harvestOrder={session.cityList.harvestOrder}
        />
      ) : null}
      {session.season.warning ? <SeasonWarningModal warning={session.season.warning} onConfirm={session.season.dismissWarning} /> : null}
      {announcements.open ? <AnnouncementModal slice={announcements} onClose={announcements.closeList} /> : null}
      {session.alliance.open ? (
        <AllianceModal
          alliance={session.alliance}
          marks={session.allianceMarks}
          transfers={session.cityTransfers}
          rallies={session.allianceRallies}
          helps={session.allianceHelps}
          myId={session.account?.accountId ?? null}
          city={session.city}
          cityList={session.cityList}
          onClose={session.alliance.closePanel}
        />
      ) : null}
      {/* 强提醒与公告弹窗同为 z-50，按 DOM 顺序叠放：强提醒必须最后渲染，才盖在公告弹窗之上 */}
      {announcements.strongQueue.length > 0 ? (
        <StrongRemindModal queue={announcements.strongQueue} onConfirm={() => void announcements.confirmStrong()} onHide={announcements.hideStrong} />
      ) : null}
      {/* 新手接入弹窗（AISLG-267）：自动弹 / Agent 面板手动打开共用一个开关 */}
      {guide.open ? (
        <NewcomerGuideModal
          agent={session.agent}
          auto={!props.guideOpen}
          onClose={closeGuide}
          onDismissForever={() => {
            props.onCloseGuide();
            guide.dismissForever();
          }}
        />
      ) : null}
    </>
  );
}
