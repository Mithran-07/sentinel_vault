import express from "express";
import request from "supertest";
import crypto from "crypto";
import { testPrisma, assertIsolatedTestDatabase } from "../../lib/test-prisma";
import { signAccessToken } from "../../lib/jwt";

// Mock the shared Prisma instance to strictly target the isolated test database
jest.mock("../../lib/prisma", () => ({
  prisma: testPrisma,
}));

import orgRoutes from "../../routes/orgs";
import * as auditModule from "../../lib/audit";
import { deactivateUserAccount } from "../../lib/user-lifecycle";
import { verifyAuditChain } from "../../lib/audit";

describe("SV-SEC-026: Organization Owner Protection & Concurrency Regression Tests", () => {
  const testRunId = `oop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  let app: express.Express;

  beforeAll(async () => {
    // Fail-closed preflight safeguard: Conclusively verify isolated test database
    const verifiedUrl = assertIsolatedTestDatabase();
    expect(verifiedUrl.pathname).toBe("/vault_test_isolated");

    const dbQuery: any = await testPrisma.$queryRaw`SELECT current_database() as db;`;
    expect(dbQuery[0].db).toBe("vault_test_isolated");

    app = express();
    app.use(express.json());
    app.use("/api/orgs", orgRoutes);
  });

  afterAll(async () => {
    try {
      await testPrisma.organizationMember.deleteMany({
        where: { user: { email: { contains: testRunId } } },
      });
      await testPrisma.organization.deleteMany({
        where: { name: { contains: testRunId } },
      });
      await testPrisma.session.deleteMany({
        where: { user: { email: { contains: testRunId } } },
      });
      await testPrisma.user.deleteMany({
        where: { email: { contains: testRunId } },
      });
    } catch (e) {
      // Ignore cleanup error
    }
    await testPrisma.$disconnect();
  });

  async function createTestUser(roleSuffix: string) {
    const email = `${testRunId}_${roleSuffix}@example.com`;
    return testPrisma.user.create({
      data: {
        email,
        authHash: `auth_${roleSuffix}`,
        kdfSalt: `salt_${roleSuffix}_${crypto.randomBytes(8).toString("hex")}`,
        kdfMemoryKb: 65536,
        kdfIterations: 3,
        kdfParallelism: 4,
        encryptedVaultKeyCiphertext: `enc_${roleSuffix}`,
        encryptedVaultKeyIv: `iv_${roleSuffix}`,
      },
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 1. Suspending the last active owner is rejected
  // ─────────────────────────────────────────────────────────────────────────────
  it("1. Suspending the last active owner is rejected with HTTP 409", async () => {
    const ownerA = await createTestUser("sole_susp_a");
    const ownerB = await createTestUser("sole_susp_b");
    const org = await testPrisma.organization.create({
      data: { name: `Org_SoleSusp_${testRunId}` },
    });

    const memberA = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: ownerA.id, role: "OWNER", status: "ACTIVE" },
    });
    const memberB = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: ownerB.id, role: "OWNER", status: "ACTIVE" },
    });

    const tokenA = signAccessToken({ sub: ownerA.id, email: ownerA.email });

    // A. Verify rejection when active owner count is 1
    // Spy on tx.organizationMember.count to simulate a sole active owner condition under lock
    const origTx = testPrisma.$transaction.bind(testPrisma);
    const txSpy = jest.spyOn(testPrisma, "$transaction").mockImplementationOnce(async (cb: any) => {
      return origTx(async (tx: any) => {
        const origCount = tx.organizationMember.count.bind(tx.organizationMember);
        tx.organizationMember.count = async (args: any) => {
          if (args?.where?.role === "OWNER" && args?.where?.status === "ACTIVE") {
            return 1; // Sole active owner
          }
          return origCount(args);
        };
        return cb(tx);
      });
    });

    const soleRes = await request(app)
      .patch(`/api/orgs/${org.id}/members/${memberB.id}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ status: "SUSPENDED" });

    expect(soleRes.status).toBe(409);
    expect(soleRes.body.code).toBe("CANNOT_SUSPEND_SOLE_ORG_OWNER");
    expect(soleRes.body.error).toContain("Cannot suspend the sole active owner");

    txSpy.mockRestore();

    // Verify PostgreSQL state: Owner B remains ACTIVE (rollback confirmed)
    const freshB = await testPrisma.organizationMember.findUnique({ where: { id: memberB.id } });
    expect(freshB?.status).toBe("ACTIVE");

    // B. Self-modification is rejected with 400
    const selfRes = await request(app)
      .patch(`/api/orgs/${org.id}/members/${memberA.id}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ status: "SUSPENDED" });
    expect(selfRes.status).toBe(400);
    expect(selfRes.body.error).toBe("Cannot modify own status");
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 2. Removing the last active owner is rejected
  // ─────────────────────────────────────────────────────────────────────────────
  it("2. Removing the last active owner is rejected with HTTP 409", async () => {
    const ownerA = await createTestUser("sole_del_a");
    const ownerB = await createTestUser("sole_del_b");
    const org = await testPrisma.organization.create({
      data: { name: `Org_SoleDel_${testRunId}` },
    });

    const memberA = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: ownerA.id, role: "OWNER", status: "ACTIVE" },
    });
    const memberB = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: ownerB.id, role: "OWNER", status: "ACTIVE" },
    });

    const tokenA = signAccessToken({ sub: ownerA.id, email: ownerA.email });

    // A. Verify rejection when active owner count is 1
    const origTx = testPrisma.$transaction.bind(testPrisma);
    const txSpy = jest.spyOn(testPrisma, "$transaction").mockImplementationOnce(async (cb: any) => {
      return origTx(async (tx: any) => {
        const origCount = tx.organizationMember.count.bind(tx.organizationMember);
        tx.organizationMember.count = async (args: any) => {
          if (args?.where?.role === "OWNER" && args?.where?.status === "ACTIVE") {
            return 1; // Sole active owner
          }
          return origCount(args);
        };
        return cb(tx);
      });
    });

    const soleDelRes = await request(app)
      .delete(`/api/orgs/${org.id}/members/${memberB.id}`)
      .set("Authorization", `Bearer ${tokenA}`);

    expect(soleDelRes.status).toBe(409);
    expect(soleDelRes.body.code).toBe("CANNOT_REMOVE_SOLE_ORG_OWNER");
    expect(soleDelRes.body.error).toContain("Cannot remove the sole active owner");

    txSpy.mockRestore();

    // Verify PostgreSQL state: Owner B remains ACTIVE (rollback confirmed)
    const freshB = await testPrisma.organizationMember.findUnique({ where: { id: memberB.id } });
    expect(freshB?.status).toBe("ACTIVE");

    // B. Self-removal is rejected with HTTP 400
    const selfDel = await request(app)
      .delete(`/api/orgs/${org.id}/members/${memberA.id}`)
      .set("Authorization", `Bearer ${tokenA}`);
    expect(selfDel.status).toBe(400);
    expect(selfDel.body.error).toBe("Cannot remove oneself");
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 3. Two owners concurrently suspending each other cannot leave zero active owners
  // ─────────────────────────────────────────────────────────────────────────────
  it("3. Two owners concurrently suspending each other: exactly one succeeds, one rejected with 409, org retains 1 active owner", async () => {
    const ownerA = await createTestUser("race_susp_a");
    const ownerB = await createTestUser("race_susp_b");
    const org = await testPrisma.organization.create({
      data: { name: `Org_RaceSuspFixed_${testRunId}` },
    });

    const memberA = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: ownerA.id, role: "OWNER", status: "ACTIVE" },
    });
    const memberB = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: ownerB.id, role: "OWNER", status: "ACTIVE" },
    });

    const tokenA = signAccessToken({ sub: ownerA.id, email: ownerA.email });
    const tokenB = signAccessToken({ sub: ownerB.id, email: ownerB.email });

    // Controlled interleaving: Owner A holds its transaction briefly under advisory lock
    // to allow Owner B to enter requireOrgOwnership while Owner B is still active,
    // ensuring Owner B reaches and blocks on the PostgreSQL advisory lock.
    const originalRecordAudit = auditModule.recordAuditEvent;
    let requestAHeld = false;
    const auditSpy = jest
      .spyOn(auditModule, "recordAuditEvent")
      .mockImplementation(async (userId, eventType, metadata, tx) => {
        if (userId === ownerA.id && !requestAHeld) {
          requestAHeld = true;
          await new Promise((r) => setTimeout(r, 80));
        }
        return originalRecordAudit(userId, eventType, metadata, tx);
      });

    // Competing requests: Owner A suspends Owner B AND Owner B suspends Owner A concurrently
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

    auditSpy.mockRestore();

    const statuses = [resA.status, resB.status].sort();
    // Exactly one must succeed (200) and one must be rejected under lock with 409 (CANNOT_SUSPEND_SOLE_ORG_OWNER)
    expect(statuses).toEqual([200, 409]);

    const rejectedRes = resA.status === 409 ? resA : resB;
    expect(rejectedRes.body.code).toBe("CANNOT_SUSPEND_SOLE_ORG_OWNER");
    expect(rejectedRes.body.error).toContain("Cannot suspend the sole active owner");

    // CRITICAL DATABASE STATE ASSERTION:
    // Organization MUST have exactly 1 active owner in PostgreSQL (never 0)
    const activeOwners = await testPrisma.organizationMember.findMany({
      where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
    });
    expect(activeOwners).toHaveLength(1);

    const suspendedOwners = await testPrisma.organizationMember.findMany({
      where: { orgId: org.id, role: "OWNER", status: "SUSPENDED" },
    });
    expect(suspendedOwners).toHaveLength(1);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 4. Concurrent cross-actions (one suspension and one removal) cannot orphan the organization
  // ─────────────────────────────────────────────────────────────────────────────
  it("4. Concurrent cross-actions (one suspension, one removal): exactly one succeeds, one rejected with 409, org retains 1 active owner", async () => {
    const ownerA = await createTestUser("cross_act_a");
    const ownerB = await createTestUser("cross_act_b");
    const org = await testPrisma.organization.create({
      data: { name: `Org_CrossActFixed_${testRunId}` },
    });

    const memberA = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: ownerA.id, role: "OWNER", status: "ACTIVE" },
    });
    const memberB = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: ownerB.id, role: "OWNER", status: "ACTIVE" },
    });

    const tokenA = signAccessToken({ sub: ownerA.id, email: ownerA.email });
    const tokenB = signAccessToken({ sub: ownerB.id, email: ownerB.email });

    // Controlled interleaving: Owner A holds its transaction briefly under advisory lock
    const originalRecordAudit = auditModule.recordAuditEvent;
    let requestAHeld = false;
    const auditSpy = jest
      .spyOn(auditModule, "recordAuditEvent")
      .mockImplementation(async (userId, eventType, metadata, tx) => {
        if (userId === ownerA.id && !requestAHeld) {
          requestAHeld = true;
          await new Promise((r) => setTimeout(r, 80));
        }
        return originalRecordAudit(userId, eventType, metadata, tx);
      });

    // Competing cross-actions: Owner A suspends Owner B while Owner B removes Owner A concurrently
    const [resA, resB] = await Promise.all([
      request(app)
        .patch(`/api/orgs/${org.id}/members/${memberB.id}`)
        .set("Authorization", `Bearer ${tokenA}`)
        .send({ status: "SUSPENDED" }),
      request(app)
        .delete(`/api/orgs/${org.id}/members/${memberA.id}`)
        .set("Authorization", `Bearer ${tokenB}`),
    ]);

    auditSpy.mockRestore();

    // Exactly one action succeeds (200 for suspension or 204 for removal),
    // and the competing action is rejected with HTTP 409 under advisory lock
    if (resA.status === 200) {
      expect(resB.status).toBe(409);
      expect(resB.body.code).toBe("CANNOT_REMOVE_SOLE_ORG_OWNER");
      expect(resB.body.error).toContain("Cannot remove the sole active owner");
    } else {
      expect(resA.status).toBe(409);
      expect(resA.body.code).toBe("CANNOT_SUSPEND_SOLE_ORG_OWNER");
      expect(resA.body.error).toContain("Cannot suspend the sole active owner");
      expect(resB.status).toBe(204);
    }

    // CRITICAL DATABASE STATE ASSERTION:
    // Exactly 1 active owner remains in PostgreSQL
    const activeOwners = await testPrisma.organizationMember.findMany({
      where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
    });
    expect(activeOwners).toHaveLength(1);
  });


  // ─────────────────────────────────────────────────────────────────────────────
  // 5. A legitimate operation that leaves another active owner succeeds
  // ─────────────────────────────────────────────────────────────────────────────
  it("5. Legitimate operation that leaves another active owner succeeds cleanly", async () => {
    const owner1 = await createTestUser("multi_1");
    const owner2 = await createTestUser("multi_2");
    const owner3 = await createTestUser("multi_3");
    const org = await testPrisma.organization.create({
      data: { name: `Org_MultiOwner_${testRunId}` },
    });

    const m1 = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: owner1.id, role: "OWNER", status: "ACTIVE" },
    });
    const m2 = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: owner2.id, role: "OWNER", status: "ACTIVE" },
    });
    const m3 = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: owner3.id, role: "OWNER", status: "ACTIVE" },
    });

    const token1 = signAccessToken({ sub: owner1.id, email: owner1.email });

    // Step 1: Owner 1 suspends Owner 2 (leaving 2 active owners: Owner 1 and Owner 3)
    const suspRes = await request(app)
      .patch(`/api/orgs/${org.id}/members/${m2.id}`)
      .set("Authorization", `Bearer ${token1}`)
      .send({ status: "SUSPENDED" });

    expect(suspRes.status).toBe(200);
    expect(suspRes.body.data.status).toBe("SUSPENDED");

    let activeCount = await testPrisma.organizationMember.count({
      where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
    });
    expect(activeCount).toBe(2);

    // Step 2: Owner 1 removes Owner 3 (leaving 1 active owner: Owner 1)
    const delRes = await request(app)
      .delete(`/api/orgs/${org.id}/members/${m3.id}`)
      .set("Authorization", `Bearer ${token1}`);

    expect(delRes.status).toBe(204);

    activeCount = await testPrisma.organizationMember.count({
      where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
    });
    expect(activeCount).toBe(1);

    // Step 3: Owner 1 reactivates Owner 2
    const reactivateRes = await request(app)
      .patch(`/api/orgs/${org.id}/members/${m2.id}`)
      .set("Authorization", `Bearer ${token1}`)
      .send({ status: "ACTIVE" });

    expect(reactivateRes.status).toBe(200);
    expect(reactivateRes.body.data.status).toBe("ACTIVE");

    activeCount = await testPrisma.organizationMember.count({
      where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
    });
    expect(activeCount).toBe(2);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 6. Non-owner membership management and existing authorization rules continue to work
  // ─────────────────────────────────────────────────────────────────────────────
  it("6. Non-owner membership management and existing authorization rules continue to work", async () => {
    const owner = await createTestUser("auth_owner");
    const regularMember = await createTestUser("auth_member");
    const outsider = await createTestUser("auth_outsider");
    const org = await testPrisma.organization.create({
      data: { name: `Org_AuthRules_${testRunId}` },
    });

    await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: owner.id, role: "OWNER", status: "ACTIVE" },
    });
    const regMem = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: regularMember.id, role: "MEMBER", status: "ACTIVE" },
    });

    const ownerToken = signAccessToken({ sub: owner.id, email: owner.email });
    const memberToken = signAccessToken({ sub: regularMember.id, email: regularMember.email });
    const outsiderToken = signAccessToken({ sub: outsider.id, email: outsider.email });

    // A. Outsider is rejected with 403 (Forbidden: Not a member)
    const outsiderRes = await request(app)
      .patch(`/api/orgs/${org.id}/members/${regMem.id}`)
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({ status: "SUSPENDED" });
    expect(outsiderRes.status).toBe(403);

    // B. Regular member cannot modify members (403: Requires OWNER role)
    const memberRes = await request(app)
      .patch(`/api/orgs/${org.id}/members/${regMem.id}`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ status: "SUSPENDED" });
    expect(memberRes.status).toBe(403);

    // C. Owner can suspend a regular member without owner count restriction
    const suspMemRes = await request(app)
      .patch(`/api/orgs/${org.id}/members/${regMem.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ status: "SUSPENDED" });
    expect(suspMemRes.status).toBe(200);
    expect(suspMemRes.body.data.status).toBe("SUSPENDED");

    // D. Owner can remove a regular member
    const delMemRes = await request(app)
      .delete(`/api/orgs/${org.id}/members/${regMem.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(delMemRes.status).toBe(204);

    const freshMem = await testPrisma.organizationMember.findUnique({ where: { id: regMem.id } });
    expect(freshMem?.status).toBe("REMOVED");

    // E. Invalid status returns 400
    const invalidStatusRes = await request(app)
      .patch(`/api/orgs/${org.id}/members/${regMem.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ status: "INVALID_STATUS" });
    expect(invalidStatusRes.status).toBe(400);

    // F. Target member not found returns 404
    const notFoundRes = await request(app)
      .patch(`/api/orgs/${org.id}/members/nonexistent-id`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ status: "ACTIVE" });
    expect(notFoundRes.status).toBe(404);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 7. Database state remains consistent after rejected operations and transaction failures
  // ─────────────────────────────────────────────────────────────────────────────
  it("7. Database state remains consistent after rejected operations and transaction failures", async () => {
    const owner1 = await createTestUser("rollback_1");
    const owner2 = await createTestUser("rollback_2");
    const org = await testPrisma.organization.create({
      data: { name: `Org_TxFailure_${testRunId}` },
    });

    await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: owner1.id, role: "OWNER", status: "ACTIVE" },
    });
    const m2 = await testPrisma.organizationMember.create({
      data: { orgId: org.id, userId: owner2.id, role: "OWNER", status: "ACTIVE" },
    });

    const token1 = signAccessToken({ sub: owner1.id, email: owner1.email });

    // Inject an unexpected failure during the transaction (e.g. audit logging failure)
    const auditSpy = jest.spyOn(auditModule, "recordAuditEvent").mockImplementationOnce(() => {
      throw new Error("SIMULATED_AUDIT_TRANSACTION_FAILURE");
    });

    const failRes = await request(app)
      .patch(`/api/orgs/${org.id}/members/${m2.id}`)
      .set("Authorization", `Bearer ${token1}`)
      .send({ status: "SUSPENDED" });

    expect(failRes.status).toBe(500);

    auditSpy.mockRestore();

    // Verify complete PostgreSQL rollback: m2 MUST STILL BE ACTIVE
    const freshM2 = await testPrisma.organizationMember.findUnique({ where: { id: m2.id } });
    expect(freshM2?.status).toBe("ACTIVE");

    // Verify active owner count is still 2
    const activeCount = await testPrisma.organizationMember.count({
      where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
    });
    expect(activeCount).toBe(2);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // 8. Lock-Ordering & Cross-Lifecycle Concurrency Tests (User Deactivation vs Org Operations)
  // ─────────────────────────────────────────────────────────────────────────────
  describe("8. Lock-Ordering & Cross-Lifecycle Concurrency Tests (User Deactivation vs Org Operations)", () => {
    it("8.1 Concurrent user deactivation vs member suspension by the SAME owner serializes without deadlock", async () => {
      const ownerA = await createTestUser("deact_susp_A");
      const ownerB = await createTestUser("deact_susp_B");
      const org = await testPrisma.organization.create({
        data: { name: `Org_LockOrder_1_${testRunId}` },
      });

      const memberA = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: ownerA.id, role: "OWNER", status: "ACTIVE" },
      });
      const memberB = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: ownerB.id, role: "OWNER", status: "ACTIVE" },
      });

      const tokenA = signAccessToken({ sub: ownerA.id, email: ownerA.email });

      // Owner A concurrently initiates:
      // Action 1: Deactivate their own account (deactivateUserAccount: User Lock -> Org Lock)
      // Action 2: Suspend Owner B in the org (PATCH /members/:id: User Lock -> Org Lock)
      // Prior to unified hierarchical locking, this could produce a circular deadlock if Path 2 acquired Org before User.
      // With unified locking, both acquire User Lock(ownerA) before Org Lock(org).
      const [deactResult, patchResult] = await Promise.allSettled([
        deactivateUserAccount(ownerA.id),
        request(app)
          .patch(`/api/orgs/${org.id}/members/${memberB.id}`)
          .set("Authorization", `Bearer ${tokenA}`)
          .send({ status: "SUSPENDED" }),
      ]);

      // Assert that NEITHER operation threw a PostgreSQL deadlock error (40P01)
      if (deactResult.status === "rejected") {
        expect(deactResult.reason.message).not.toContain("deadlock detected");
      }
      if (patchResult.status === "fulfilled") {
        expect(patchResult.value.status).not.toBe(500);
      }

      // Assert database invariants:
      // The organization MUST retain at least 1 active owner (never 0)
      const activeOwners = await testPrisma.organizationMember.findMany({
        where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
      });
      expect(activeOwners.length).toBeGreaterThanOrEqual(1);

      // Verify audit chain integrity for Owner A
      const chainVerification = await verifyAuditChain(ownerA.id);
      expect(chainVerification.valid).toBe(true);
    });

    it("8.2 Concurrent user deactivation of Owner A vs removal of Owner A by Co-Owner B serializes cleanly", async () => {
      const ownerA = await createTestUser("deact_rem_A");
      const ownerB = await createTestUser("deact_rem_B");
      const org = await testPrisma.organization.create({
        data: { name: `Org_LockOrder_2_${testRunId}` },
      });

      const memberA = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: ownerA.id, role: "OWNER", status: "ACTIVE" },
      });
      const memberB = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: ownerB.id, role: "OWNER", status: "ACTIVE" },
      });

      const tokenB = signAccessToken({ sub: ownerB.id, email: ownerB.email });

      // Owner A deactivates while Owner B concurrently removes Owner A from the organization
      const [deactResult, deleteResult] = await Promise.allSettled([
        deactivateUserAccount(ownerA.id),
        request(app)
          .delete(`/api/orgs/${org.id}/members/${memberA.id}`)
          .set("Authorization", `Bearer ${tokenB}`),
      ]);

      // Assert neither encountered deadlock
      if (deactResult.status === "rejected") {
        expect(deactResult.reason.message).not.toContain("deadlock detected");
      }
      if (deleteResult.status === "fulfilled") {
        expect(deleteResult.value.status).not.toBe(500);
      }

      // Assert organization retains exactly Owner B as active owner
      const activeOwners = await testPrisma.organizationMember.findMany({
        where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
      });
      expect(activeOwners).toHaveLength(1);
      expect(activeOwners[0].userId).toBe(ownerB.id);

      // Verify audit chain continuity for both owners
      const chainA = await verifyAuditChain(ownerA.id);
      expect(chainA.valid).toBe(true);
      const chainB = await verifyAuditChain(ownerB.id);
      expect(chainB.valid).toBe(true);
    });

    it("8.3 Sole active owner deactivation rejected with 409 under concurrent non-owner member removal", async () => {
      const soleOwner = await createTestUser("sole_owner_concurrent");
      const regularMember = await createTestUser("regular_member_concurrent");
      const org = await testPrisma.organization.create({
        data: { name: `Org_SoleOwner_Concurrent_${testRunId}` },
      });

      await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: soleOwner.id, role: "OWNER", status: "ACTIVE" },
      });
      const regMemberRecord = await testPrisma.organizationMember.create({
        data: { orgId: org.id, userId: regularMember.id, role: "MEMBER", status: "ACTIVE" },
      });

      const ownerToken = signAccessToken({ sub: soleOwner.id, email: soleOwner.email });

      // Concurrently: sole owner attempts deactivation while also removing the regular member
      const [deactResult, deleteResult] = await Promise.allSettled([
        deactivateUserAccount(soleOwner.id),
        request(app)
          .delete(`/api/orgs/${org.id}/members/${regMemberRecord.id}`)
          .set("Authorization", `Bearer ${ownerToken}`),
      ]);

      // Sole owner deactivation MUST be rejected with HTTP 409
      expect(deactResult.status).toBe("rejected");
      if (deactResult.status === "rejected") {
        expect(deactResult.reason.statusCode).toBe(409);
        expect(deactResult.reason.code).toBe("CANNOT_DELETE_SOLE_ORG_OWNER");
      }

      // Assert sole owner was NOT soft-deleted
      const freshUser = await testPrisma.user.findUnique({ where: { id: soleOwner.id } });
      expect(freshUser?.deletedAt).toBeNull();

      // Assert organization still has exactly 1 active owner
      const activeOwners = await testPrisma.organizationMember.count({
        where: { orgId: org.id, role: "OWNER", status: "ACTIVE" },
      });
      expect(activeOwners).toBe(1);
    });
  });
});
