# Sentinel Vault release manifest

**Release preparation only.** The local branch is `codex/cp1a-test-baseline`. Its HEAD and the independently queried `Mithran-07/sentinel_vault` main both point to `0532e2809896f16df86c7a82added10c103fce11`. `old_origin` points at a different repository. The working tree is the source for the local verification.

| Group | Include in review |
|---|---|
| A · Existing security work | All incoming `server/` changes and migrations, the CP1E and earlier test harnesses and evidence, `client/src/lib/api.ts`, and `client/src/app/sso-callback/page.tsx`. Use the CP1B through CP1E inventories to distinguish historical checkpoints within this group. |
| B · Frontend presentation | `client/tailwind.config.ts`, `client/src/app/globals.css`, `layout.tsx`, landing, registration, vault, security settings, enterprise workspace, profile, trash and share page layouts. Include shared AppShell, wallet picker, inspector, component chrome and dialog changes under `client/src/components/`. |
| C · Product presentation | `README.md`, `client/public/brand/sentinel-mark.svg`, `docs/product/`, including design evidence, original banner, published-image candidates and architecture diagrams. |
| D · Exclusions | `client/tsconfig.tsbuildinfo`, local project-status file, browser profiles, local logs, database files, .env files, node_modules and .next. Review the incoming CI diff independently of frontend UI work. |

### Presentation file inventory

- Workspace routes under `client/src/app/`: `page.tsx`, `layout.tsx`, `globals.css`, `register/page.tsx`, `vault/page.tsx`, `enterprise/page.tsx`, `settings/security/page.tsx`, `profile/page.tsx`, `trash/page.tsx` and `share/[id]/page.tsx`.
- Mixed routes under `client/src/app/`: `login/page.tsx`, `enterprise/login/page.tsx` and `audit/page.tsx`.
- Shared presentation under `client/src/components/`: `AppShell.tsx`, `ScreenHeading.tsx`, `VaultMotif.tsx`, `CredentialFields.tsx`, `WalletSwitcher.tsx`, `ItemModal.tsx`, `ShareModal.tsx`, `CommandPalette.tsx`, `OnboardingModal.tsx`, `MfaSettings.tsx`, `PasskeySettings.tsx`, `RecoveryCodeSettings.tsx`, `ActiveSessions.tsx`, `ui/Button.tsx` and `ui/Modal.tsx`.
- Token configuration and mark: `client/tailwind.config.ts` and `client/public/brand/sentinel-mark.svg`.
- Product materials: repository `README.md`, `docs/product/*.md`, `docs/product/*.jsonl`, `docs/product/browser-walkthrough.cjs`, `docs/product/media/`.

## Mixed provenance

`client/src/app/login/page.tsx` combines the CP1B authentication transitions, CP1C callback handling and V2 sign-in styling. `client/src/app/enterprise/login/page.tsx` combines the CP1C federation contract with the redesigned enterprise form. `client/src/app/audit/page.tsx` combines CP1C verified-chain messaging with the timeline presentation. These files require hunk-level review. The first release-preparation pass used historical manifests, which supplied hashes and provenance without original bytes. The final sign-off located a retained pre-redesign Git tree and compared it directly, as documented below.

## Recommended commit order

1. Preserve and independently review the CP1B–CP1E security baseline, including functional sections of mixed frontend files. Establish its intended release revision before creating a presentation commit. Carry migrations only through their separately approved review and rollout process.
2. Apply the frontend presentation changes on top of that baseline. Compare mixed files against the independently validated security baseline and inspect every staged hunk. Keep cryptography, auth contracts and backend out of the V2 presentation commit.
3. Add the README, original artwork, verified product screenshots and review documentation in a separate commit. Exclude generated caches and credential-bearing artifacts. Re-run checks against the combined revision before release.

## Vercel inspection

The existing [public domain](https://sentinalvault.vercel.app) responded HTTP 200 with a Vercel response header. The repository contains no Vercel link metadata in either root or client and no checked-in Vercel config. No authorized Vercel management connector or CLI session was available. The frontend build script is `npm run build` in `client/`. The local `client/next.config.js` contains no API rewrites. This alone cannot establish the public routing performed in Vercel or elsewhere.

Before approving a deployment, verify project/team identity, Git repository, production branch, root directory, build/install commands, current deployment Git SHA, public domain aliases, API routes/rewrites, and which pushes trigger production. Confirm through configuration names and routing behavior that published frontend and SSO API use the exact shared HTTPS origin required by CP1E. Avoid copying environment values into release evidence. No commits, pushes, project settings or deployments were made.

## Final sign-off provenance update

A retained Codex tree, `4b49bcd05a6abbade8d08f32867bdcabdfe91448`, predates the V2 presentation changes. It has the pre-redesign login, enterprise login and audit route bytes. The incoming candidate tree is `ea0650ebbf595a75623114e9360aafa47fe7ec9e`. These are Git tree objects, rather than checkout branches or formal milestone commits. Read-only comparisons show that 108 of 109 protected files match the earlier tree. The single difference is the existing test-only OIDC protocol/issuer assertions in `server/src/__tests__/cp1c/oidc-state.test.ts`, which match the incoming candidate. Some CP1E reports and evidence were finalized after the earlier snapshot. The two trees establish a defensible source split with the documented test addendum. They do not establish a byte-for-byte snapshot of all final CP1E evidence at the earlier point.

The proposed sequence and exact mixed-file hunk references are in [proposed-staging.json](signoff/proposed-staging.json). Review the historical evidence separately from executable payloads before staging. The three proposed commits remain subject to explicit owner approval. The index received no changes.

### Backend dependency and rollout order

The local frontend invokes the SSO receipt completion endpoint and expects its full-session or MFA-challenge response. GitHub main at `0532e28` does not implement that completion contract. The local server also reads CP1E issuer/protocol fields, so that server revision requires its matching schema. Public HTTP headers do not identify the active API or prove contract compatibility.

If approved, establish and independently review the security baseline first. Confirm both additive schema migrations are separately authorized for the deployment database, review the impact on legacy links, apply prerequisites before schema-dependent backend code, and verify the backend and shared HTTPS routing before frontend rollout. If the active backend already meets those requirements, document the deployed revision and migration state. A frontend-only release targeting the known GitHub main API would leave the redesigned SSO flow incompatible.
