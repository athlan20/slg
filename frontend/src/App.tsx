import { useMemo, useState } from 'react';
import type { LeaderboardKind } from './api/protocol';
import { AppShell } from './components/shell/AppShell';
import { LoginPanel } from './components/LoginPanel';
import { ThemePickerModal } from './components/ThemeSwitcher';
import { ModalHost } from './components/shell/ModalHost';
import { BattleReportModalProvider } from './state/battleReportModal';
import { GameContext, type GameState } from './state/GameContext';
import { HeroContext, type HeroPickState } from './state/heroContext';
import { NavProvider } from './state/NavContext';
import { ScoutReportModalProvider } from './state/scoutReportModal';
import { useGameSession } from './state/useGameSession';
import { useIncomingAttacks } from './state/useIncomingAttacks';
import { reportShareLabel } from './components/chat/chatText';
import { useCopy } from './i18n/bundle';
import { MappStatusScreen } from './mapp/MappStatusScreen';
import { QianliAssets } from './theme-assets/QianliAssets';

export default function App() {
  const session = useGameSession();
  const landing = useCopy().LANDING_COPY;
  const loggedIn = session.account !== null;
  // 出发城坐标（AISLG-72）：当前操作的城（缺省主城）在 GET_STATE cities 里的世界坐标；未分配坐标的城不给行军时长预估
  const activeCityRef = session.cityList.cities.find((item) => item.id === session.cityList.activeCityId) ?? session.cityList.cities[0] ?? null;
  const marchOrigin = activeCityRef !== null && activeCityRef.x !== null && activeCityRef.y !== null ? { x: activeCityRef.x, y: activeCityRef.y } : null;

  // 弹窗开关：排行榜（v23 AISLG-61）/ 黄巾之乱详情 / 顶栏胶囊重开的来袭提醒
  const [leaderboardOpen, setLeaderboardOpen] = useState(false);
  const [leaderboardKind, setLeaderboardKind] = useState<LeaderboardKind>('power');
  const [ytOpen, setYtOpen] = useState(false);
  const [warningOpen, setWarningOpen] = useState(false);
  // 新手接入弹窗（AISLG-267）：Agent 面板「接入指引」手动打开（自动弹由 ModalHost 自己判断）
  const [guideOpen, setGuideOpen] = useState(false);
  const { fetchLeaderboard } = session;
  const openLeaderboard = (kind: LeaderboardKind = leaderboardKind) => {
    setLeaderboardKind(kind);
    setLeaderboardOpen(true);
    void fetchLeaderboard(kind);
  };

  // NPC 来袭记录（到达前一直有效）：顶栏警报胶囊 / 军情摘要用
  const incoming = useIncomingAttacks(session.npcWarnings, session.account?.accountId ?? null);

  // 出征带将上下文（v36 AISLG-114）：出征 / 侦察 / 截击 / 运输表单的「随队将领」选择器共用
  const heroSession = session.heroSession;
  const heroPick = useMemo<HeroPickState>(
    () => ({
      heroes: heroSession.state?.heroes ?? [],
      selectedHeroId: heroSession.selectedHeroId,
      selectHero: heroSession.selectHero,
      afterMarch: () => {
        heroSession.selectHero(null);
        void heroSession.fetchHeroes();
      },
    }),
    [heroSession.state, heroSession.selectedHeroId, heroSession.selectHero, heroSession.fetchHeroes],
  );

  const game: GameState = {
    session,
    marchOrigin,
    incoming,
    openWarning: () => setWarningOpen(true),
    openLeaderboard,
    openYellowTurban: () => setYtOpen(true),
    openNewcomerGuide: () => setGuideOpen(true),
  };

  return (
    <HeroContext.Provider value={heroPick}>
      <ScoutReportModalProvider city={session.city}>
        <GameContext.Provider value={game}>
          <NavProvider>
            {/* 战报弹窗宿主放在 GameContext / NavProvider 内：弹窗的「定位」要经 useMapJump 取会话与导航（AISLG-203） */}
            <BattleReportModalProvider
              fetchReportById={session.world.fetchBattleReportById}
              onShareReport={(report) => session.chat.shareDraft({ card: { kind: 'report', reportId: report.id }, label: reportShareLabel(report) })}
            >
              {loggedIn ? (
                <QianliAssets>
                  <AppShell />
                  {session.theme.open ? <ThemePickerModal key={session.account?.accountId} theme={session.theme} /> : null}
                  <ModalHost
                    leaderboardOpen={leaderboardOpen}
                    leaderboardKind={leaderboardKind}
                    onSelectLeaderboardKind={openLeaderboard}
                    onCloseLeaderboard={() => {
                      setLeaderboardOpen(false);
                      session.closeLeaderboard();
                    }}
                    ytOpen={ytOpen}
                    onCloseYt={() => setYtOpen(false)}
                    warningOpen={warningOpen}
                    onCloseWarning={() => setWarningOpen(false)}
                    guideOpen={guideOpen}
                    onCloseGuide={() => setGuideOpen(false)}
                  />
                </QianliAssets>
              ) : typeof __MAPP__ !== 'undefined' && __MAPP__ ? (
                <MappStatusScreen
                  mode={session.loginError ? (session.loginErrorCode === 'MAPP_TRUST_LEVEL_LOW' ? 'trust-level-low' : 'error') : 'loading'}
                  errorCode={session.loginErrorCode ?? undefined}
                  message={session.loginError ?? undefined}
                  onRetry={session.loginWithMapp}
                />
              ) : (
                <main role="主体-未登录" className="flex h-dvh justify-center overflow-y-auto p-3">
                  <div role="主体-登录框" className="mt-[10vh] h-fit w-full max-w-lg">
                    <section role="未登录-游戏介绍" className="mb-3">
                      <h1 role="未登录-游戏介绍-标题" className="text-lg font-semibold">{landing.title}</h1>
                      <p role="未登录-游戏介绍-正文" className="mt-1 text-[13px] text-faint">{landing.intro}</p>
                      <p role="未登录-游戏介绍-链接" className="mt-1 text-[13px]">
                        <a href="/agent-api.md" data-umami-event="footer_link" data-umami-event-target="agent-api" className="underline">{landing.agentDocs}</a>
                      </p>
                    </section>
                    <LoginPanel
                      booting={session.booting}
                      loginBusy={session.loginBusy}
                      loginError={session.loginError}
                      lastUsername={session.lastUsername}
                      onLogin={(username, password) => void session.login(username, password)}
                      connectForWechat={session.connectForWechat}
                      onWechatToken={(token) => void session.loginWithWechatToken(token)}
                      onGoogleToken={(token) => void session.loginWithGoogleToken(token)}
                    />
                  </div>
                </main>
              )}
            </BattleReportModalProvider>
          </NavProvider>
        </GameContext.Provider>
      </ScoutReportModalProvider>
    </HeroContext.Provider>
  );
}
