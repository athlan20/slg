/** 已登录外壳（方案 D「导航工作区」）：侧栏 + 顶栏 + 单页工作区 + 底栏。工作区一次只放一页，每页是固定单屏网格，
 *  内容放不下就分页 / 截断，任何窗口尺寸都不出现竖向滚动条。账号相关确认框在这里挂载。 */

import { useEffect, useState } from 'react';
import { useGame } from '../../state/GameContext';
import { useNav } from '../../state/NavContext';
import { activeMarches } from '../../state/progressItems';
import { AgentPage } from '../pages/AgentPage';
import { ArmyPage } from '../pages/ArmyPage';
import { CityPage } from '../pages/CityPage';
import { GrowthPage } from '../pages/GrowthPage';
import { IntelPage } from '../pages/IntelPage';
import { MapPage } from '../pages/MapPage';
import { OverviewPage } from '../pages/OverviewPage';
import { StarTowerPage } from '../pages/StarTowerPage';
import { AccountDialogs, type AccountDialogMode } from './AccountDialogs';
import { BattlefieldModal } from '../BattlefieldModal';
import { MarketModal } from '../MarketModal';
import { BottomBar } from './BottomBar';
import { ChatWindow } from '../chat/ChatWindow';
import { Sidebar, type NavBadges } from './Sidebar';
import { TopBar } from './TopBar';
import { SeasonOverlay } from '../season/SeasonOverlay';
import { ConnectionLostBanner } from './ConnectionLostBanner';

export function AppShell() {
  const { session, incoming, openWarning, openLeaderboard } = useGame();
  const { page, go, seenReportId, requestExchange, battlefieldAsk } = useNav();
  const [dialog, setDialog] = useState<AccountDialogMode | null>(null);
  const [battlefieldOpen, setBattlefieldOpen] = useState(false);
  // 施计弹窗里的「去战场商店兑换」：请求 id 变化即打开剧本战场（商店在里面）
  useEffect(() => {
    if (battlefieldAsk.id > 0) {
      setBattlefieldOpen(true);
      void session.battlefield.fetchState();
      void session.stratagem.fetch();
    }
  }, [battlefieldAsk.id, session.battlefield]);
  const [marketOpen, setMarketOpen] = useState(false);
  const city = session.city;
  const onSelectCity = (cityId: string) => void session.switchCity(cityId);

  // 导航角标（docs 第 4 节）：总览 = NPC 来袭数（红）；城池 = 建造队列条数；军队 = 在外行军数；
  // 养成 = 进行中的研究数；情报 = 进入情报页后新到的战报数；Agent 无
  const newReports = (session.world.battleReports ?? []).filter((report) => report.id > seenReportId).length;
  const badges: NavBadges = {
    overview: { count: incoming.length, hot: true },
    city: { count: city?.queue.length ?? 0 },
    army: { count: city ? activeMarches(city).length : 0 },
    growth: { count: session.techSession.tech?.research ? 1 : 0 },
    intel: { count: page === 'intel' ? 0 : newReports },
  };

  return (
    <div role="导航布局" className="nav-shell">
      <Sidebar
        page={page}
        onNavigate={go}
        badges={badges}
        cityList={session.cityList}
        switching={city === null}
        onSelectCity={onSelectCity}
        account={session.account?.username ?? null}
        connection={session.connection}
        cityLoaded={city !== null}
        onRename={() => setDialog('rename')}
        onSettings={() => setDialog('settings')}
        onSwitchAccount={() => setDialog('switch')}
        onReset={() => setDialog('reset')}
        onDiscardBranch={() => setDialog('discard')}
        onMoveCity={() => setDialog('move')}
        onSetCapital={() => setDialog('capital')}
        onExchange={() => requestExchange()}
        onLeaderboard={() => openLeaderboard()}
        chatOpen={session.chat.open}
        chatUnread={session.chat.unreadTotal}
        onToggleChat={() => session.chat.setOpen(!session.chat.open)}
        announcementUnread={session.announcements.unreadCount}
        onOpenAnnouncements={session.announcements.openList}
        allianceBadge={session.alliance.badge + session.cityTransfers.badge + session.allianceRallies.badge + session.allianceHelps.badge}
        onOpenAlliance={session.alliance.openPanel}
        onOpenItems={session.items.openPanel}
      />
      <TopBar
        page={page}
        city={city}
        incoming={incoming}
        onOpenWarning={openWarning}
        onOpenLeaderboard={() => openLeaderboard()}
        onExchange={session.exchangeGold}
        onStartTruce={session.startTruce}
        onCancelTruce={session.cancelTruce}
        onCancelCityTruce={session.cancelCityTruce}
        season={session.season.info}
        cityList={session.cityList}
        onSelectCity={onSelectCity}
        switching={city === null}
        battlefield={session.battlefield.state?.event ?? null}
        onOpenBattlefield={() => {
          setBattlefieldOpen(true);
          // v86（AISLG-211）：商店里的计谋令行要显示持有数 / 上限
          if (session.stratagem.state === null) {
            void session.stratagem.fetch();
          }
        }}
        onOpenMarket={() => setMarketOpen(true)}
      />
      <main role="导航-工作区" className="nav-work">
        {page === 'overview' ? <OverviewPage /> : null}
        {page === 'map' ? <MapPage /> : null}
        {page === 'city' ? <CityPage /> : null}
        {page === 'army' ? <ArmyPage /> : null}
        {page === 'growth' ? <GrowthPage /> : null}
        {page === 'starTower' ? <StarTowerPage /> : null}
        {page === 'intel' ? <IntelPage /> : null}
        {page === 'agent' ? <AgentPage /> : null}
      </main>
      <BottomBar
        city={city}
        research={session.techSession.tech?.research ?? null}
        broadcasts={session.allBroadcasts}
        onOpenBroadcasts={() => void session.fetchServerBroadcasts()}
        onOpenAnnouncement={session.announcements.openAnnouncement}
        allianceBadge={session.alliance.badge + session.cityTransfers.badge + session.allianceRallies.badge + session.allianceHelps.badge}
        onOpenAlliance={session.alliance.openPanel}
      />
      <ChatWindow />
      {battlefieldOpen ? <BattlefieldModal onClose={() => setBattlefieldOpen(false)} /> : null}
      {marketOpen ? <MarketModal onClose={() => setMarketOpen(false)} /> : null}
      <SeasonOverlay season={session.season} />
      {session.reconnectGaveUp ? <ConnectionLostBanner onRetry={session.retryReconnect} replaced={session.replacedElsewhere} /> : null}
      {dialog ? (
        <AccountDialogs
          mode={dialog}
          cityName={city?.name ?? null}
          onClose={() => setDialog(null)}
          onSwitchAccount={() => void session.logout()}
          onResetAccount={session.resetAccount}
          onRenameCity={session.renameCity}
          onDiscardCity={() => session.discardCity(city?.id ?? '')}
          cityId={city?.id ?? null}
          cityList={session.cityList}
          timeScale={city?.timeScale ?? 1}
          onSetCapital={session.setCapital}
          moveCityView={session.cityList.moveCity}
          items={session.cityList.items}
          moveCity={session.moveCity}
          onPickMoveOnMap={(cityId) => {
            session.moveCity.startPick(cityId);
            setDialog(null);
            go('map');
          }}
          onBuyItems={() => {
            setDialog(null);
            session.items.openPanel();
          }}
        />
      ) : null}
    </div>
  );
}
