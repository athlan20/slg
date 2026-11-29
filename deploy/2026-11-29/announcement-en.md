**Faction lairs are weaker across the board and pay double per kill; the 16 unique heroes now have signature skills; season titles show next to names, and the top 10 on the Power board get ingots at season end.**

This update (v0.2.17 → v0.2.18) brings three things: weaker lairs, unique-hero signature skills, and visible season rewards.

**1. Weaker lairs, double reward rate**

Many players said lairs were "impossible": camp 1 was scaled to the 10th-ranked account's total power, so even the strongest single city of a mid-ranked player couldn't take it. The bar is now lower:

- **Camp 1** is now **30% of the 20th-ranked power** (was 35% of 10th); **camp 20** is now **25% of the 3rd-ranked power** (was 35%). Camps in between still ramp up. Based on earlier rankings, camp 1 drops to about 1/4 of before, camp 10 to about 40%, camp 20 to about 70% — mid-ranked players can take the first camps, the last ones are still for the top accounts and relay attacks.
- **Kill rewards doubled**: per point of garrison power destroyed, gold 2 → **4**, and wood / food / stone / iron 10 → **20** each. Weaker camps × double rate ≈ the same total for a full clear. Prestige stays 1 : 1; destruction ranking rewards are unchanged.
- **Existing lairs are recalculated right away**; the current camp keeps its remaining-HP ratio instead of refilling. Destroyed lairs are unaffected.
- Unchanged: wall damage reduction, recovering 1 camp after 24 hours without attacks, daily refresh that only goes up, suppression tiers.

**2. Signature skills for unique heroes**

The 16 one-of-a-kind heroes (8 from famous cities, 3 Yellow Turban, 5 faction leaders) used to have the same stats as recruitable wandering heroes. Each now has a signature skill:

- **Always-on part**: attack / damage-reduction bonus for specific troop types, a notch stronger than regular specialties; also works in the Arena and Star Tower.
- **Conditional part**: an army-wide bonus when fighting the five factions (lairs, faction cities, siege armies — including defending against their sieges). It does not trigger against players, regular NPC cities, the Arena or Star Tower. Battle reports show whether it triggered.
- Matchups: Lü Bu vs any faction; Ma Chao and Xu Huang vs the Liangzhou Rebels; Zhang He vs Wuhuan; Yan Liang vs the Heishan Army; Zhang Fei and Huang Zhong vs Nanman; Gan Ning vs Shanyue; Zhang Jiao, Zhang Bao and Zhang Liang vs the Yellow Turbans or any faction; the five faction leaders (Han Sui, Tadun, Meng Huo, Fei Zhan, Zhang Yan) vs the other four. Take one lair, get its leader, and the next one gets easier.
- **Higher Leadership**: newly obtained unique heroes roll 60–75 Leadership; ones you already have are raised to at least 60, with other stats and assigned points unchanged.
- The skill stays with the hero — if captured or handed over, the new owner can use it. Exact numbers are in hero details and the hero codex.

**3. Season rewards you can see**

- **Titles next to names**: the top-3 season titles of every board now show after names in chat, leaderboards, the Hall of Fame and on the map, visible to everyone. Champions get a gold name and a gold border on their main city.
- **Top 10 on the Power board get ingots at season change**: #1 gets 1000, each rank 100 less, #10 gets 100. **Starting with this season's end**, based on the ranking at season change; you can find them under "My Honors".
- Each leaderboard tab now shows its rewards and a countdown to season end.

**Notes**

- Protocol version is now v122. Titles (v119): chat, leaderboards, Hall of Fame and tile owners add displayTitle / champion; GET_SEASON adds myIngotRewards. Heroes (v120): HeroView and FamousClaimView add uniqueSkill; battle-report hero snapshots add uniqueSkillTriggered. Lairs (v121) only change numbers, no field changes. Available to both players and Agents; see the protocol docs.
- If you use slg-mcp, please upgrade to the latest version (0.2.18).
