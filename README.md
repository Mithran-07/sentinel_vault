![Sentinel Vault — Zero-knowledge credential security](docs/product/media/sentinel-vault-banner.svg)

**A private workspace for credentials, built around client-side encryption.**

[Public site](https://sentinalvault.vercel.app) · [Architecture notes](ARCHITECTURE.md) · [Design implementation map](docs/product/design-implementation-map.md) · [Security checkpoint evidence](docs/audit/CP1E_RELEASE_EVIDENCE.md)

![Next.js](https://img.shields.io/badge/Next.js-14-272923?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-application-3178C6?style=flat-square)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-storage-336791?style=flat-square)
![AES-256-GCM](https://img.shields.io/badge/AES--256--GCM-client%20encryption-B52E13?style=flat-square)

[Product](#product) · [Screenshots](#product-preview) · [Architecture](#trust-boundaries) · [Local setup](#local-development) · [Verification](#testing-and-release)

The public site is the existing deployment. The Chalk & Vermilion redesign is under local review.

## Product

- Organize logins, notes, payment cards, identities, SSH keys and API credentials in wallets.
- Encrypt vault items in the browser. Use a separate authentication flow to establish the server session.
- Share credentials with encrypted, expiring links. The link fragment carries the decryption material.
- Manage TOTP, passkeys, recovery codes, and active sessions. Review credential health locally and inspect the account audit log.
- Configure enterprise federation for supported, linked organization accounts. Deployment and trust requirements apply.

## Product preview

| Chalk desktop | Ember desktop |
|---|---|
| [![Chalk vault and credential inspector](docs/product/media/authenticated/vault-desktop-chalk.png)](docs/product/media/authenticated/vault-desktop-chalk.png) | [![Ember vault workspace](docs/product/media/authenticated/vault-desktop-ember.png)](docs/product/media/authenticated/vault-desktop-ember.png) |
| [![Security settings with synthetic data](docs/product/media/authenticated/security-desktop-chalk.png)](docs/product/media/authenticated/security-desktop-chalk.png) | [![Synthetic audit timeline](docs/product/media/authenticated/audit-desktop-chalk.png)](docs/product/media/authenticated/audit-desktop-chalk.png) |

| Mobile credential inspector | Mobile navigation |
|---|---|
| [![Chalk credential inspector on mobile](docs/product/media/authenticated/credential-mobile-chalk.png)](docs/product/media/authenticated/credential-mobile-chalk.png) | [![Ember mobile workspace navigation](docs/product/media/authenticated/navigation-mobile-ember.png)](docs/product/media/authenticated/navigation-mobile-ember.png) |

These captures use synthetic accounts and credentials from the local build. [Public gallery](docs/product/media/screenshots/) · [Authenticated gallery](docs/product/media/authenticated/)

## Trust boundaries

```mermaid
flowchart LR
    subgraph Browser
      A[Master password] --> B[Argon2id key derivation]
      B --> C[Local vault key unlock]
      C --> D[AES-GCM credential encryption]
    end
    D -->|Encrypted credential and metadata| E[Express API]
    E -->|Prisma| F[(PostgreSQL)]
    E --> G[Session and audit records]
```

Master-password derivation and vault decryption run in the browser. The server handles authentication, authorization, persistence and audit writes. The audit chain checks recorded event hashes and links. Detecting a removed suffix requires an independently retained chain tip.

### Key hierarchy

The browser derives the master encryption key and authentication material from the master password. The master encryption key unwraps the randomly generated vault key. The vault key encrypts and decrypts individual items using AES-GCM. Refresh cookies authorize API access and do not recover the local vault key.

### Secure sharing

```mermaid
sequenceDiagram
    participant Sender as Sender browser
    participant API as Express API
    participant Recipient as Recipient browser
    Sender->>Sender: Generate share key and encrypt credential
    Sender->>API: Persist ciphertext and expiry
    Sender-->>Recipient: Share URL with key in fragment
    Recipient->>API: Request shared ciphertext by ID
    Recipient->>Recipient: Decrypt locally with fragment key
```

Share expiration and revocation govern future server access. A recipient who previously decrypted an item could retain its contents.

### Enterprise identity

SAML and OIDC federation issue a short-lived completion receipt. The isolated CP1E baseline binds account links to the verified issuer, protocol and provider subject. Membership, MFA when configured, and local vault-key unlock remain separate controls. The current production revision is documented independently of the local implementation.

### Technology stack

| Layer | Implementation |
|---|---|
| Interface | Next.js App Router, React, Tailwind CSS, TypeScript |
| Key derivation and encryption | Argon2id, Web Crypto AES-GCM |
| API and storage | Express, Prisma, PostgreSQL |
| Authentication | JWT sessions, TOTP, WebAuthn, recovery codes, SAML, OIDC |
| Security services | Redis-backed production challenge tracking and AWS KMS integration |

## Local development

Use a disposable database and synthetic credentials. Configure the backend and frontend from their checked-in environment examples.

1. Start local PostgreSQL with `docker compose up -d`.
2. In `server/`, copy `.env.example` to `.env` and configure the disposable database and development secrets. Run `npm ci`, `npx prisma generate`, `npx prisma migrate deploy` against that database, then `npm run dev`.
3. In `client/`, copy `.env.example` to `.env.local` and point `NEXT_PUBLIC_API_URL` at the local backend's `/api`. Run `npm ci` and `npm run dev`.
4. Open [localhost:3000](http://localhost:3000). Use `npm run build` in `client/` for the production frontend check.

## Repository

| Path | Responsibility |
|---|---|
| [client/](client) | Next.js views, client-side vault cryptography and theme |
| [server/](server) | Express routes, access checks and Prisma persistence |
| [docs/audit/](docs/audit) | Isolated security verification and acceptance decisions |
| [docs/product/](docs/product) | Design mapping and project media |

Enterprise SSO on the current local security checkpoint requires one shared public HTTPS origin. The public deployment and local security checkpoint may represent different revisions. [SSO verification and limits](docs/audit/CP1E_RELEASE_EVIDENCE.md)


## Testing and release

Run `npm run build` in `client/`. See the [frontend verification report](docs/product/frontend-verification.md) for runtime results and the [release manifest](docs/product/release-manifest.md) for deployment configuration and commit planning.

The current SSO support contract requires a shared public HTTPS origin for the application and API. Production migration and verified legacy identity relinking require separate review. Existing audit records missing original hash inputs remain unverifiable, and history truncation requires an independently retained chain tip. Live provider, browser and infrastructure coverage is recorded per checkpoint.


No standalone repository license file was found in the reviewed tree. Third-party dependencies retain their own licenses.
