-- AlterTable
ALTER TABLE "SsoTransaction" ADD COLUMN     "browserBindingHash" TEXT;

-- CreateTable
CREATE TABLE "SamlAuthRequest" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "browserBindingHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),

    CONSTRAINT "SamlAuthRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SsoCompletion" (
    "id" TEXT NOT NULL,
    "ticketHash" TEXT NOT NULL,
    "browserBindingHash" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "ssoIdentityId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),

    CONSTRAINT "SsoCompletion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SamlAuthRequest_requestId_key" ON "SamlAuthRequest"("requestId");

-- CreateIndex
CREATE INDEX "SamlAuthRequest_expiresAt_idx" ON "SamlAuthRequest"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "SsoCompletion_ticketHash_key" ON "SsoCompletion"("ticketHash");

-- CreateIndex
CREATE INDEX "SsoCompletion_expiresAt_idx" ON "SsoCompletion"("expiresAt");

-- AddForeignKey
ALTER TABLE "SamlAuthRequest" ADD CONSTRAINT "SamlAuthRequest_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "IdentityProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SsoCompletion" ADD CONSTRAINT "SsoCompletion_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "IdentityProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SsoCompletion" ADD CONSTRAINT "SsoCompletion_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SsoCompletion" ADD CONSTRAINT "SsoCompletion_ssoIdentityId_fkey" FOREIGN KEY ("ssoIdentityId") REFERENCES "SsoIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SsoCompletion" ADD CONSTRAINT "SsoCompletion_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

