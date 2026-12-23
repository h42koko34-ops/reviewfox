# Data safety + App content — draft answers (verify before submission)

These answers must match the shipped build exactly. Re-verify after the
final domain, Firebase project, and demo company exist.

## Data collected / shared

| Data | Collected | Shared | Purpose | Optional? |
|---|---|---|---|---|
| Name, email, phone (profile) | Yes | No | Account management | Phone optional |
| Company/branch/employee records | Yes | No | App functionality | No |
| Invoice photo (OCR) | Yes, processed | Gemini API for OCR extraction | App functionality | Employee chooses capture/manual |
| Claim data (customer name/phone if consented, invoice no., time) | Yes | No | Matching, rewards | Phone only with customer consent |
| Google review content (public reviewer name/text/stars) | Yes | No | Sync + matching | Company connects Google |
| Approximate/precise location | Only if company enables + employee agrees per claim | No | Claim verification signal | Yes; refusal never blocks |
| Device push token (FCM) | Only after notification consent | Firebase (Google) | Notifications | Yes |
| App activity (claims, decisions, last-seen) | Yes | No | Functionality, fraud prevention, analytics (aggregate) | No |
| Crash/diagnostics | Android vitals via Play | Google Play | Stability | No |

- Data is encrypted in transit (HTTPS). No sale of data. No ads.
- No data collected from children; target audience is business users (18+).
- Account creation: no open self-service; company accounts provisioned,
  employees invited. In-app deletion + web deletion page exist.
- Permissions: Internet, network state, camera (on tap), notifications
  (opt-in). No contacts, SMS, call log, background location, or storage
  browsing; gallery uses the system picker.

## App content declarations

- Ads: none. In-app purchases: none in the Android app (B2B subscription
  is managed outside the app; no prices or purchase links in-app).
- Content rating: business/productivity, no user-generated public content
  (reviews are read from Google, replies are manager-approved drafts
  copied manually; nothing is published by the app).
- Government/financial/health claims: none.
- COVID/news: not applicable.
