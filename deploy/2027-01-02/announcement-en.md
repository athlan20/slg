Greetings, Lords! Based on your recent feedback regarding late-season troop upkeep, this update halves army food consumption across the board, and highlights our new permanent theme and recent improvements:

1. **Army Food Upkeep Halved (Protocol v180)**
   - **In-City Garrison**: Hourly food upkeep reduced from **1x** to **0.5x**, easing late-season maintenance pressure.
   - **Troops Afield**: Hourly food upkeep for marching, returning, wilderness garrisons, ally assists, and alliance rallies (gathering & marching) reduced from **2x** to **1x** — preserving the 2:1 field-to-city ratio while doubling expedition and rally sustainability.
   - **Unchanged**: Base troop `foodUse` stats, Supply tech (-3% per level), fixed-city food exemption, and Battlefield-specific upkeep rules remain unchanged. Recruitment previews, UI hints, and Agent API docs are updated accordingly.

2. **New Global Theme: "A Thousand Li" (千里江山)**
   - **Landscape Visual Overhaul**: A full-game blue-green landscape theme featuring custom banners, building artwork, and harmonized UI styling across all views and modals.
   - **Permanent Unlock**: Available for **2,000 Ingots** — buy once to unlock permanently on your account across devices and seasons.
   - **How to Preview**: Open the **Account Menu → Themes** in the web client to preview and unlock. The 4 free themes (Paper, Night, Gilded, Crimson) remain free to switch anytime.

3. **Recent Quality-of-Life & Performance Improvements**
   - **World Progress**: City lists now open in a dedicated modal with per-lord fixed-city ownership counts.
   - **Performance & Agent API**: Multiple backend optimizations for marching and map queries to reduce peak latency, plus `subscribePushes` on `LOGIN` so auxiliary Agent connections can opt out of unnecessary push traffic.

Good luck on the battlefield!
