# Chalk & Vermilion V2 implementation map

[Approved Figma collection](https://www.figma.com/design/LZE1z8mmMRp70IthVX1cgD)

| Existing route or surface | Figma node | Reuse and implementation |
|---|---|---|
| / | 6:106 inside 6:102 | Landing navigation, editorial hero, VaultMotif, technology strip and existing synthetic product showcase |
| /login, /sso-callback | 6:203 inside 6:102, 9:401, 9:905 | Login view and existing password, MFA and SSO handlers |
| /register, /enterprise/login | 8:208, 8:612, 9:401, 9:905 | Existing forms using shared input and button tokens |
| /vault | 6:249 inside 6:102, 8:208, 8:612, 9:401, 9:905 | AppShell, wallet selector, category filters, item list and inspector |
| Credential and share dialogs | 10:709, 10:1301, 10:1893, 10:2074, 17:1188, 17:1656 | ItemModal, ShareModal and Modal |
| /share/[id] | 8:208, 8:612, 9:401, 9:905 | Existing shared credential renderer |
| /settings/security | 15:1078, 15:1503 | MfaSettings, PasskeySettings, RecoveryCodeSettings and ActiveSessions |
| /health, /enterprise, /audit, /profile, /trash | 8:208, 8:612, 9:401, 9:905 | Existing routed views inside AppShell |
| Vault onboarding | 18:1412, 18:1518 | OnboardingModal |
| Foundations | 11:1173 | Global tokens, existing Tailwind configuration and shared Button/Input |

Remote `Mithran-07/sentinel_vault` main and local HEAD matched at `0532e28` when inspected. The working tree contains uncommitted CP1E server and frontend work. Local presentation edits use those newer frontend handlers. A release from GitHub main would combine these presentation changes with an older authentication baseline unless the intended backend/client compatibility and release revision are confirmed first. The existing Vercel site returned HTTP 200 from its public URL. Its project linkage, deployment branch and build settings were not available from local configuration.

## Verification and release status

The production frontend build compiled and typechecked all current routes. The three existing frontend contract suites passed 24/24. Chrome verified landing and login headings, computed Chalk and Ember canvas colors, local logo loading and no document overflow at widths 1440 and 390. The eight captures show the running local build. The completion pass replaced the fallback-font images with public captures that loaded all three design fonts. An earlier capture was taken while a rebuild invalidated the server's static asset manifest. The preview was restarted and every image was replaced after asserting the computed colors. [Browser observations](browser-verification.jsonl)

The redesigned landing leads with the approved editorial hero and geometric motif while retaining the existing product showcase and capability content. The login reuses the existing authentication state and handler logic. The vault uses an inline inspector from 1280 px when a credential is selected and an overlay below that width. Subsequent work added route-level and dialog presentation and exercised representative authenticated flows. Refer to the [frontend verification report](frontend-verification.md) for the final scope and remaining design and browser checks.

No release commit, push, preview deployment or production deployment was made. Publishing from remote main would omit the locally retained security changes, including the current SSO callback route. Publishing the full working tree would include unapproved server and migration changes. Review the intended release baseline and verify the existing Vercel project, production branch, root, build settings and shared HTTPS API routing before publication.
