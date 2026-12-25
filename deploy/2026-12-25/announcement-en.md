Hello Lords! Today's update (Protocol **v168–v169**) introduces **Alliance Resource Help**, adds the new **Trade Permit** shop item, and fixes the daily market trade limit reset bug:

1. **New Feature: Alliance Resource Help**
   - **Request Help**: Open the new **Help** tab in the Alliance modal to request Food, Wood, Stone, or Iron (Gold excluded). Each player can keep **1 active request** at a time (12-hour duration, 4-hour cooldown between requests, cancellable anytime).
   - **Tiered Daily Quotas** (based on requester's main-city Government level, reset at **00:00 Beijing Time**, scaled by server speed):
     - Lv 1–5: **3,000** per request / **6,000** daily
     - Lv 6–10: **15,000** per request / **30,000** daily
     - Lv 11–15: **50,000** per request / **100,000** daily
     - Lv 16+: **150,000** per request / **300,000** daily
   - **Donate & Rewards**: Allies with **main-city Government ≥ Lv 6 and ≥ 24 hours in the alliance** can donate partially or fill the request in one click. Donations deduct a **5% transport fee** and travel via **real caravans** (do not consume Parade Ground slots). Your **first donation each day** grants **2,000 Gold** to your main city.

2. **New Shop Item: Trade Permit (Seasonal Market Expansion)**
   - **Price & Duration**: **150 Gift / 150 Ingot**. Valid for the **current season only, non-stackable, and cleared on new season** (max 1 active per season; attempting to use another while active is rejected without consuming the item; unused Ingot-purchased permits in your bag still carry over across seasons).
   - **Effects**: While active, adds **+500,000 (scaled by server speed)** to your daily Market trade limit and expands max open orders from **5 to 10**. Web usage includes a confirmation dialog showing remaining season time.

3. **Bug Fix: Daily Market Trade Limit Reset**
   - Fixed an issue where the Market's daily trade counter accumulated historical trades across days without resetting. Quotas now properly reset every day at **00:00 Beijing Time**.

Good luck on the battlefield!
