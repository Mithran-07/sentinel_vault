# Chalk & Vermilion V2 frontend verification

The local candidate uses the approved Figma route atlases, security settings, interaction sheets and onboarding boards. The [implementation map](design-implementation-map.md) connects the screens to their references and existing components. The desktop and mobile Figma frames served as visual references. Individual routes still require exhaustive overlay comparison and state coverage before design sign-off.

| Surface | Implemented presentation |
|---|---|
| Public and auth | Editorial landing, split sign-in and registration, dedicated enterprise sign-in, wrapped-key callback instructions and an explicit MFA challenge heading. |
| Vault and wallet | Charcoal rail with wallet context, integrated wide-screen inspector, responsive list and overlay, bottom navigation, labeled search and sorting, six credential forms and wallet creation, switching, editing and eligible deletion. Card, identity, SSH and API credential details now appear in the inspector. Sensitive fields have separate reveal controls. |
| Sharing | Branded share creation, link result and revoked states, recipient detail card with expiry and unsupported-link feedback. Credential presentation is shared for card, identity, SSH and API entries. |
| Security | Responsive five-tab settings, a dedicated local health section and retained passkey, TOTP, recovery and session controls. `/health` still directs to the security overview. |
| Account | Audit timeline, profile identity and counts, enterprise membership and provider settings, trash with stacked mobile rows, onboarding and command palette. Existing organization and provider form behavior remains in place. |
| Interaction states | Responsive scrollable credential, share and common dialog sheets, status feedback, focusable credential actions, and explicit empty and loading states. |

## Typography and color

Chrome loaded Space Grotesk, Inter and JetBrains Mono through the existing Google Fonts stylesheet. The authenticated and final public screenshots use the loaded fonts. The initial fallback-font public gallery was replaced after checking all three font faces in each capture. Ember uses **#181A17**, the `--chalk` canvas token returned by the approved Ember desktop atlas and foundations. The previous brief's #171916 was the stated intended value. Chalk uses #F3F3EF. Existing theme preference storage is shared across the workspace.

## Test environment and commands

The browser used local Express and Next.js with synthetic credentials. The PostgreSQL instance identified itself as the disposable CP1E cluster at 127.0.0.1:55439, with the expected database, synthetic role, data directory and seven applied migrations. The verification used the unchanged backend and no production data or mock login. The browser resolved only loopback and the existing Google Fonts hosts. The site at the public Vercel URL was queried read-only.

- `NEXT_PUBLIC_API_URL=http://127.0.0.1:4196/api npm --prefix client run build` passed, including Next.js type checking.
- The existing CP1A, CP1B and CP1C frontend Jest selections passed 24/24 with the isolated Jest setup.
- The browser report lists completed flow checks and document-width measurements. The browser viewport matrix covers the vault in both themes at 320, 375, 390, 414, 768, 1024, 1280, 1440 and 1920 px. An initial 320 px check found one extra pixel. The header spacing change brought the document width to 320 px.
- Traceability check compared 109 incoming tracked and untracked server, API, crypto and workflow files against their pre-task SHA-256 digests. All matched. Build metadata was restored.

[Browser observations](authenticated-browser.jsonl) · [Enterprise and security tab checks](enterprise-browser.jsonl) · [Authenticated captures](media/authenticated/) · [Public captures](media/screenshots/) · [Release manifest](release-manifest.md)

## Remaining sign-off

The browser fixtures cover representative credential CRUD and open all six form variants. They do not establish successful save/edit for every credential type, hardware-backed passkey enrollment, real IdP callbacks, or CSRF/cookie behavior on the public deployment. Browser checks opened the invite dialog, the OIDC and SAML configuration forms, and all four management tabs. They did not send invitations, save an IdP configuration, or enroll security factors. Physical-device keyboard behavior, expiry by elapsed time, broader focus-trap checks and exact per-frame visual comparison also remain unverified. Release is held for baseline review and access to the existing Vercel project settings.
