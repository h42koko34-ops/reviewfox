# Reviewer access — setup instructions (do not commit credentials)

Play reviewers must reach every role without Omar's help, OTP, or real
customer data. Before closed testing:

1. Create a labelled demo company (e.g. "ReviewFox Demo") in Production
   only with Omar's explicit approval, with fictional branches, employees,
   claims, and reviews marked as demo data.
2. Create two reusable accounts: company manager + employee. Store their
   credentials only in Play Console "App access" instructions and Omar's
   password manager — never in Git, docs, or chat.
3. Keep the demo company on a non-billing state; the Android app contains
   no prices, purchase flow, or billing panel by design.
4. Reviewer notes (English) to paste into Play Console:

> ReviewFox is a B2B operations app for existing and invited customers.
> Company accounts are provisioned by us; employees join by manager
> invitation, so there is no public sign-up. Use the manager account to
> see the decision queue, employees, claims, and owner dashboard, and the
> employee account to record a claim with an invoice photo. Subscriptions
> are managed outside the app; the app contains no purchase flow, prices,
> or external payment links. Google location connection is optional for
> review and opens in the system browser. Account deletion is available
> in account settings and at /delete-account on our website.

5. Verify both accounts from a clean device outside Egypt before submit,
   and after every release that touches auth.
