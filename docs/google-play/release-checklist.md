# Release checklist — internal → closed → production

## Before internal testing

- [ ] Final domain live; Android server URL points at it; OAuth redirects updated
- [ ] Firebase project + `google-services.json` placed (gitignored); FCM env set
- [ ] Upload keystore created + backed up offline; CI secrets set
- [ ] `bundleRelease` signed, target API 36, lint clean, versionCode bumped
- [ ] Install from Play internal track on a real phone: login persists,
      logout clears push, camera/OCR, gallery, offline banner, deep link,
      external OAuth, push consent + receipt + tap navigation
- [ ] No prices / demo-request / billing anywhere in the Android build
- [ ] Demo manager + employee accounts verified (reviewer-access.md)

## Closed testing (new personal account)

- [ ] 15–18 real testers recruited (12 minimum, 14 continuous days)
- [ ] Feedback channel + daily crash/vitals check; fix blockers only
- [ ] Measure on real devices: claim journey, OCR success/time, manager
      decision time, cold start on a mid/low-end phone over 4G

## Before production submission

- [ ] Data safety + App content match the shipped build (data-safety.md)
- [ ] Listing copy/screenshots approved by Omar; privacy/terms legal review
- [ ] Asset Links verified with Play signing fingerprint
- [ ] Support + deletion pages live on the final domain
- [ ] Rollback plan: halt rollout / staged release; web fixes ship instantly,
      native fixes need a new AAB
- [ ] Omar's explicit separate approval to submit production
- [ ] Annual calendar: target API bump + policy review
