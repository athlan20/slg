**This update focuses on easing friction and opening up the pace: much wider march concurrency, more generous daily plunder and query headroom, faster wild-tile resource recovery, and smoother Five Factions defense and lair sieges.**

**1. Roomier Marching and Plundering**

- **Expanded per-city march queues**: While keeping the growth rule that a city's Parade Ground cannot exceed its Government level, the maximum number of simultaneous deployed armies per city has been raised substantially—making multi-front plundering, occupation, scouting, transfers, and ally assists far more comfortable.
- **Relaxed daily plunder diminishing returns**: The full-yield daily plunder window has been broadened considerably and the decay tiers simplified, keeping returns more steady for active play.

**2. Faster Wild-Tile Resource Recovery**

- **Quicker reserve replenishment**: Wild-tile resource reserves now recover naturally at a faster pace. Depleted tiles refill sooner, and the baseline gathering output while garrisoned on an exhausted tile rises along with it, keeping map resource turnover healthier.

**3. Lighter Five Factions Defense & More Forgiving Lair Raids**

- **Account-wide siege repel cooldown**: After successfully repelling a siege from any of the Five Factions, the cooldown now protects all of your branch cities across all five factions—preventing back-to-back relay sieges from multiple factions.
- **Longer lair recovery window**: Faction lairs now take much longer to regenerate camps when left unattacked, giving players more breathing room to regroup across days and coordinate pushes.

**4. More Generous Query Rate-Limit Quotas**

- To match expanded march queues and multi-Agent workflows, per-account query quotas have been raised further—especially on the Agent side. Active play and multi-city operations have plenty of room to breathe, while runaway infinite loops remain guarded.

**Notes**

- All changes are rule and balance adjustments with no breaking schema or field changes; existing players and Agents benefit immediately without code changes. Protocol documentation and the `slg-mcp` manifest will be updated in sync.
