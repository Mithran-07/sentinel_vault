import express from "express";
import request from "supertest";
import crypto from "crypto";
import { testPrisma, assertIsolatedTestDatabase } from "../../lib/test-prisma";
import { signAccessToken } from "../../lib/jwt";

// Mock the shared Prisma instance to strictly target the isolated test database
jest.mock("../../lib/prisma", () => ({
  prisma: testPrisma,
}));

// Import routes and lifecycle logic AFTER the mock is in place
import authRoutes from "../../routes/auth";
import orgRoutes from "../../routes/orgs";
import { deactivateUserAccount } from "../../lib/user-lifecycle";
import { recordAuditEvent, verifyAuditChain } from "../../lib/audit";

describe("Batch F Verification Suite (Isolated PostgreSQL Database)", () => {
  const testRunId = `bf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  let app: express.Express;

  beforeAll(async () => {
    // Step 0 Preflight Safeguard: Conclusively verify isolated test environment
    const verifiedUrl = assertIsolatedTestDatabase();
    expect(verifiedUrl.pathname).toBe("/vault_test_isolated");

    const dbQuery: any = await testPrisma.$queryRaw`SELECT current_database() as db, current_user as u;`;
    expect(dbQuery[0].db).toBe("vault_test_isolated");

    // Initialize express app mounted with relevant routes for HTTP testing
    app = express();
    app.use(express.json());
    app.use("/api/auth", authRoutes);
    app.use("/api/orgs", orgRoutes);
  });

  afterAll(async () => {
    // Clean up records created in this test run from the isolated test database
    try {
      await testPrisma.organizationMember.deleteMany({
        where: { user: { email: { contains: testRunId } } },
      });
      await testPrisma.organization.deleteMany({
        where: { name: { contains: testRunId } },
      });
      await testPrisma.auditEvent.deleteMany({
        where: { metadata: { path: ["testRunId"], equals: testRunId } },
      });
      await testPrisma.session.deleteMany({
        where: { user: { email: { contains: testRunId } } },
      });
      await testPrisma.user.deleteMany({
        where: { email: { contains: testRunId } },
      });
    } catch (e) {
      // Ignore cleanup error in test
    }
    await testPrisma.$disconnect();
  });

  // Helper to create test user in isolated test database
  async function createTestUser(suffix: string) {
    const email = `${testRunId}_${suffix}@example.com`;
    const user = await testPrisma.user.create({
      data: {
        email,
        authHash: `hash_${suffix}`,
        kdfSalt: `salt_${suffix}_${crypto.randomBytes(8).toString("hex")}`,
        kdfMemoryKb: 65536,
        kdfIterations: 3,
        kdfParallelism: 4,
        encryptedVaultKeyCiphertext: `enc_key_${suffix}`,
        encryptedVaultKeyIv: `iv_${suffix}`,
      },
    });
    return user;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Requirement 4: Real PostgreSQL Regression Tests
  // ─────────────────────────────────────────────────────────────────────────────
  describe("Requirement 4: Real PostgreSQL Regression Tests", () => {
    it("4.1 Transaction rollback: should roll back all state changes when shredding fails", async () => {
      const user = await createTestUser("rollback");

      // Seed prior session, MFA method, and org membership
      const session = await testPrisma.session.create({
        data: {
          userId: user.id,
          tokenFamily: crypto.randomUUID(),
          lastTokenHash: "hash1",
          expiresAt: new Date(Date.now() + 86400000),
        },
      });

      const org = await testPrisma.organization.create({
        data: { name: `Org_Rollback_${testRunId}` },
      });

      // User is a member, not sole owner, so org owner count check passes
      await testPrisma.organizationMember.create({
        data: {
          orgId: org.id,
          userId: user.id,
          role: "MEMBER",
          status: "ACTIVE",
        },
      });

      // Record an initial audit event
      await recordAuditEvent(user.id, "INITIAL_EVENT", { testRunId });
      const initialEvents = await testPrisma.auditEvent.count({ where: { userId: user.id } });

      // Simulate a failure during deactivation by intercepting tx.user.update inside the transaction
      const origTransaction = testPrisma.$transaction.bind(testPrisma);
      const txSpy = jest.spyOn(testPrisma, "$transaction").mockImplementationOnce(async (cb: any) => {
        return origTransaction(async (tx: any) => {
          tx.user.update = () => {
            throw new Error("SIMULATED_SHREDDING_FAILURE_DISK_FULL");
          };
          return cb(tx);
        });
      });

      await expect(deactivateUserAccount(user.id)).rejects.toThrow(
        "SIMULATED_SHREDDING_FAILURE_DISK_FULL"
      );

      txSpy.mockRestore();


      // Verify complete PostgreSQL transaction rollback:
      // 1. User must NOT be soft-deleted
      const freshUser = await testPrisma.user.findUnique({ where: { id: user.id } });
      expect(freshUser?.deletedAt).toBeNull();
      expect(freshUser?.encryptedVaultKeyCiphertext).toBe(user.encryptedVaultKeyCiphertext);

      // 2. Terminal audit event must NOT have been committed
      const freshEvents = await testPrisma.auditEvent.count({ where: { userId: user.id } });
      expect(freshEvents).toBe(initialEvents);

      // 3. Session must NOT be revoked
      const freshSession = await testPrisma.session.findUnique({ where: { id: session.id } });
      expect(freshSession?.revokedAt).toBeNull();

      // 4. Org membership must NOT be set to REMOVED
      const freshMember = await testPrisma.organizationMember.findFirst({
        where: { userId: user.id, orgId: org.id },
      });
      expect(freshMember?.status).toBe("ACTIVE");
    });

    it("4.2 Audit-chain continuity: should maintain cryptographic chain through terminal event", async () => {
      const user = await createTestUser("auditchain");

      // Record multiple sequential audit events
      await recordAuditEvent(user.id, "ACCOUNT_CREATED", { testRunId, step: 1 });
      await recordAuditEvent(user.id, "LOGIN_SUCCESS", { testRunId, step: 2 });
      await recordAuditEvent(user.id, "VAULT_ITEM_CREATED", { testRunId, step: 3 });
      await recordAuditEvent(user.id, "MFA_METHOD_ADDED", { testRunId, step: 4 });

      // Verify chain before deactivation
      const preCheck = await verifyAuditChain(user.id);
      expect(preCheck.valid).toBe(true);
      expect(preCheck.brokenAt).toBeNull();
      const preCount = await testPrisma.auditEvent.count({ where: { userId: user.id } });
      expect(preCount).toBe(4);

      // Execute atomic deactivation (appends USER_ACCOUNT_DELETED inside tx)
      await deactivateUserAccount(user.id, { reason: "COMPLIANCE_ERASURE" });

      // Verify cryptographic chain after deactivation
      const postCheck = await verifyAuditChain(user.id);
      expect(postCheck.valid).toBe(true);
      expect(postCheck.brokenAt).toBeNull();
      const postCount = await testPrisma.auditEvent.count({ where: { userId: user.id } });
      expect(postCount).toBe(5);


      // Inspect terminal event in DB
      const events = await testPrisma.auditEvent.findMany({
        where: { userId: user.id },
        orderBy: { sequence: "asc" },
      });
      expect(events).toHaveLength(5);
      expect(events[4].eventType).toBe("USER_ACCOUNT_DELETED");
      expect(events[4].sequence).toBeGreaterThan(events[3].sequence);
      expect(events[4].prevHash).toBe(events[3].hash);
      expect(events[4].userId).toBe(user.id); // Immutable actor retained

    });

    it("4.3 Concurrent duplicate deactivation: should serialize via advisory lock and execute idempotently", async () => {
      const user = await createTestUser("concurrent_dup");

      await recordAuditEvent(user.id, "GENESIS", { testRunId });

      // Execute two concurrent deactivation calls on the same user
      const results = await Promise.allSettled([
        deactivateUserAccount(user.id, { reason: "CONCURRENT_REQ_A" }),
        deactivateUserAccount(user.id, { reason: "CONCURRENT_REQ_B" }),
      ]);

      // Both should resolve cleanly without throwing
      expect(results[0].status).toBe("fulfilled");
      expect(results[1].status).toBe("fulfilled");

      // Verify exactly ONE terminal audit event was written
      const terminalEvents = await testPrisma.auditEvent.findMany({
        where: { userId: user.id, eventType: "USER_ACCOUNT_DELETED" },
      });
      expect(terminalEvents).toHaveLength(1);

      // Verify audit chain remains unbroken
      const chainCheck = await verifyAuditChain(user.id);
      expect(chainCheck.valid).toBe(true);
      expect(chainCheck.brokenAt).toBeNull();
      const finalCount = await testPrisma.auditEvent.count({ where: { userId: user.id } });
      expect(finalCount).toBe(2);

    });

    it("4.4 Concurrent co-owner deactivation: should prevent orphaning organization", async () => {
      const owner1 = await createTestUser("coowner_1");
      const owner2 = await createTestUser("coowner_2");

      const org = await testPrisma.organization.create({
        data: { name: `Org_DualOwner_${testRunId}` },
      });

      await testPrisma.organizationMember.createMany({
        data: [
          { orgId: org.id, userId: owner1.id, role: "OWNER", status: "ACTIVE" },
          { orgId: org.id, userId: owner2.id, role: "OWNER", status: "ACTIVE" },
        ],
      });

      // Both co-owners concurrently attempt to deactivate their accounts
      const results = await Promise.allSettled([
        deactivateUserAccount(owner1.id),
        deactivateUserAccount(owner2.id),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");

      // Exactly ONE should succeed and ONE should fail with CANNOT_DELETE_SOLE_ORG_OWNER
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const rejectionReason: any = (rejected[0] as PromiseRejectedResult).reason;
      expect(rejectionReason.code).toBe("CANNOT_DELETE_SOLE_ORG_OWNER");
      expect(rejectionReason.statusCode).toBe(409);

      // Verify the organization STILL has exactly 1 active owner (never orphaned)
      const activeOwners = await testPrisma.organizationMember.findMany({
        where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
      });
      expect(activeOwners).toHaveLength(1);
    });

    it("4.5 Organization membership removal: should update active memberships to REMOVED", async () => {
      const user = await createTestUser("membership_removal");

      const orgA = await testPrisma.organization.create({ data: { name: `Org_A_${testRunId}` } });
      const orgB = await testPrisma.organization.create({ data: { name: `Org_B_${testRunId}` } });

      await testPrisma.organizationMember.createMany({
        data: [
          { orgId: orgA.id, userId: user.id, role: "MEMBER", status: "ACTIVE" },
          { orgId: orgB.id, userId: user.id, role: "MEMBER", status: "ACTIVE" },
        ],
      });

      await deactivateUserAccount(user.id);

      const memberships = await testPrisma.organizationMember.findMany({
        where: { userId: user.id },
      });
      expect(memberships).toHaveLength(2);
      expect(memberships[0].status).toBe("REMOVED");
      expect(memberships[1].status).toBe("REMOVED");
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Requirement 5: Organization Endpoint Current Behavior & Missing Cases
  // ─────────────────────────────────────────────────────────────────────────────
  describe("Requirement 5: Organization Member Endpoints (Current Behavior & Gap Analysis)", () => {
    it("5.1 PATCH /api/orgs/:id/members/:memberId - self-suspension is blocked", async () => {
      const owner = await createTestUser("patch_self");
      const org = await testPrisma.organization.create({
        data: { name: `Org_PatchSelf_${testRunId}` },
      });
      const member = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: owner.id, role: "OWNER", status: "ACTIVE" },
      });

      const token = signAccessToken({ sub: owner.id, email: owner.email });

      const res = await request(app)
        .patch(`/api/orgs/${org.id}/members/${member.id}`)
        .set("Authorization", `Bearer ${token}`)
        .send({ status: "SUSPENDED" });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Cannot modify own status");
    });

    it("5.2 DELETE /api/orgs/:id/members/:memberId - self-removal is blocked", async () => {
      const owner = await createTestUser("delete_self");
      const org = await testPrisma.organization.create({
        data: { name: `Org_DeleteSelf_${testRunId}` },
      });
      const member = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: owner.id, role: "OWNER", status: "ACTIVE" },
      });

      const token = signAccessToken({ sub: owner.id, email: owner.email });

      const res = await request(app)
        .delete(`/api/orgs/${org.id}/members/${member.id}`)
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Cannot remove oneself");
    });

    it("5.3 PATCH /api/orgs/:id/members/:memberId - DOCUMENT CURRENT BEHAVIOR: Sequential co-owner suspension leaves 1 owner", async () => {
      const ownerA = await createTestUser("patch_coowner_a");
      const ownerB = await createTestUser("patch_coowner_b");
      const org = await testPrisma.organization.create({
        data: { name: `Org_PatchCoOwner_${testRunId}` },
      });

      await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: ownerA.id, role: "OWNER", status: "ACTIVE" },
      });
      const memberB = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: ownerB.id, role: "OWNER", status: "ACTIVE" },
      });

      const tokenA = signAccessToken({ sub: ownerA.id, email: ownerA.email });

      // Owner A suspends Owner B
      const res = await request(app)
        .patch(`/api/orgs/${org.id}/members/${memberB.id}`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ status: "SUSPENDED" });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("SUSPENDED");

      // Verify active owner count is now 1
      const activeCount = await testPrisma.organizationMember.count({
        where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
      });
      expect(activeCount).toBe(1);
    });

    it("5.4 PATCH /api/orgs/:id/members/:memberId - VERIFIED REMEDIATION: Concurrent cross-suspension cannot orphan organization", async () => {

      const ownerA = await createTestUser("race_susp_a");
      const ownerB = await createTestUser("race_susp_b");
      const org = await testPrisma.organization.create({
        data: { name: `Org_RaceSusp_${testRunId}` },
      });

      const memberA = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: ownerA.id, role: "OWNER", status: "ACTIVE" },
      });
      const memberB = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: ownerB.id, role: "OWNER", status: "ACTIVE" },
      });

      const tokenA = signAccessToken({ sub: ownerA.id, email: ownerA.email });
      const tokenB = signAccessToken({ sub: ownerB.id, email: ownerB.email });

      // Concurrent cross-suspension: Owner A suspends Owner B AND Owner B suspends Owner A
      const [resA, resB] = await Promise.all([
        request(app)
          .patch(`/api/orgs/${org.id}/members/${memberB.id}`)
          .set("Authorization", `Bearer ${tokenA}`)
          .send({ status: "SUSPENDED" }),
        request(app)
          .patch(`/api/orgs/${org.id}/members/${memberA.id}`)
          .set("Authorization", `Bearer ${tokenB}`)
          .send({ status: "SUSPENDED" }),
      ]);

      // VERIFIED REMEDIATION (SV-SEC-026):
      // One request succeeds (200), and one is rejected under lock with 409 (CANNOT_SUSPEND_SOLE_ORG_OWNER)
      const statuses = [resA.status, resB.status].sort();
      expect(statuses).toEqual([200, 409]);

      const activeOwners = await testPrisma.organizationMember.count({
        where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
      });

      // CONFIRMED: The organization STILL has exactly 1 active owner!
      expect(activeOwners).toBe(1);
    });

    it("5.5 DELETE /api/orgs/:id/members/:memberId - VERIFIED REMEDIATION: Concurrent cross-removal cannot orphan organization", async () => {
      const ownerA = await createTestUser("race_del_a");
      const ownerB = await createTestUser("race_del_b");
      const org = await testPrisma.organization.create({
        data: { name: `Org_RaceDel_${testRunId}` },
      });

      const memberA = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: ownerA.id, role: "OWNER", status: "ACTIVE" },
      });
      const memberB = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: ownerB.id, role: "OWNER", status: "ACTIVE" },
      });

      const tokenA = signAccessToken({ sub: ownerA.id, email: ownerA.email });
      const tokenB = signAccessToken({ sub: ownerB.id, email: ownerB.email });

      // Concurrent cross-removal: Owner A deletes Owner B AND Owner B deletes Owner A
      const [resA, resB] = await Promise.all([
        request(app)
          .delete(`/api/orgs/${org.id}/members/${memberB.id}`)
          .set("Authorization", `Bearer ${tokenA}`),
        request(app)
          .delete(`/api/orgs/${org.id}/members/${memberA.id}`)
          .set("Authorization", `Bearer ${tokenB}`),
      ]);

      // VERIFIED REMEDIATION (SV-SEC-026):
      // One request succeeds (204), and one is rejected under lock with 409 (CANNOT_REMOVE_SOLE_ORG_OWNER)
      const statuses = [resA.status, resB.status].sort();
      expect(statuses).toEqual([204, 409]);

      const activeOwners = await testPrisma.organizationMember.count({
        where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
      });

      // CONFIRMED: The organization STILL has exactly 1 active owner!
      expect(activeOwners).toBe(1);
    });

  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Requirement 7: HTTP-level /api/auth/kdf Verification
  // ─────────────────────────────────────────────────────────────────────────────
  describe("Requirement 7: /api/auth/kdf HTTP-Level Enumeration Resistance", () => {
    it("7.1 Active user: returns 200 and real salt and parameters", async () => {
      const user = await createTestUser("kdf_active");

      const res = await request(app).get(`/api/auth/kdf?email=${encodeURIComponent(user.email)}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        salt: user.kdfSalt,
        memoryKb: 65536,
        iterations: 3,
        parallelism: 4,
      });
    });

    it("7.2 Deleted user: returns 200 and deterministic fake salt (identical shape to nonexistent)", async () => {
      const user = await createTestUser("kdf_deleted");
      const realSalt = user.kdfSalt;

      // Soft-delete the user
      await deactivateUserAccount(user.id);

      const expectedFakeSalt = crypto
        .createHash("sha256")
        .update(user.email)
        .digest("hex")
        .slice(0, 32);

      const res = await request(app).get(`/api/auth/kdf?email=${encodeURIComponent(user.email)}`);

      expect(res.status).toBe(200);
      // Salt must NOT match the user's real salt
      expect(res.body.salt).not.toBe(realSalt);
      // Salt must match deterministic fake salt formula
      expect(res.body.salt).toBe(expectedFakeSalt);
      expect(res.body.memoryKb).toBe(65536);
      expect(res.body.iterations).toBe(3);
      expect(res.body.parallelism).toBe(4);
    });

    it("7.3 Nonexistent user: returns 200 and deterministic fake salt with identical parameters", async () => {
      const fakeEmail = `nonexistent_${testRunId}@example.com`;
      const expectedFakeSalt = crypto
        .createHash("sha256")
        .update(fakeEmail)
        .digest("hex")
        .slice(0, 32);

      const res = await request(app).get(`/api/auth/kdf?email=${encodeURIComponent(fakeEmail)}`);

      expect(res.status).toBe(200);
      expect(res.body.salt).toBe(expectedFakeSalt);
      expect(res.body.memoryKb).toBe(65536);
      expect(res.body.iterations).toBe(3);
      expect(res.body.parallelism).toBe(4);
    });

    it("7.4 Comparison: deleted vs nonexistent accounts have identical HTTP status, JSON keys, and parameter shapes", async () => {
      const deletedEmail = `${testRunId}_kdf_deleted@example.com`;
      const nonexistentEmail = `completely_unknown_${testRunId}@example.com`;

      const [delRes, nonRes] = await Promise.all([
        request(app).get(`/api/auth/kdf?email=${encodeURIComponent(deletedEmail)}`),
        request(app).get(`/api/auth/kdf?email=${encodeURIComponent(nonexistentEmail)}`),
      ]);

      expect(delRes.status).toBe(nonRes.status);
      expect(Object.keys(delRes.body).sort()).toEqual(Object.keys(nonRes.body).sort());
      expect(delRes.body.memoryKb).toBe(nonRes.body.memoryKb);
      expect(delRes.body.iterations).toBe(nonRes.body.iterations);
      expect(delRes.body.parallelism).toBe(nonRes.body.parallelism);
      expect(delRes.body.salt).toHaveLength(32);
      expect(nonRes.body.salt).toHaveLength(32);

      // Note: Response JSON equality demonstrates semantic enumeration resistance at HTTP level.
      // It does NOT claim micro-architectural or network timing indistinguishability.
    });
  });
});
