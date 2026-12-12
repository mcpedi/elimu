import { TRPCError } from "@trpc/server";
import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, gte, ilike, inArray, isNotNull, isNull, like, lt, or, sql } from "drizzle-orm";
import { normalizeSuspensionReason } from "../account-suspension";
import { z } from "zod";
const notificationCategorySchema = z.enum(["finance", "academics", "announcements", "attendance", "account", "general"]);

import {
  academicYears,
  announcements,
  assessments,
  assignments,
  attendanceRecords,
  auditLogs,
  cbcEvidence,
  cbcRubrics,
  cbcStrands,
  departments,
  feeStructures,
  guardians,
  marks,
  notifications,
  payments,
  reportCards,
  reportExports,
  receipts,
  schoolClasses,
  subscriptionPayments,
  schoolSubscriptions,
  schools,
  studentDocuments,
  studentFeeAccounts,
  studentGuardians,
  students,
  studentSubjects,
  subjects,
  teacherAssignments,
  teacherAttendance,
  teachers,
  terms,
  timetableSlots,
  users,
} from "../../drizzle/schema";
import { buildTermPerformanceTrend, calculateGrade, DEFAULT_KENYAN_GRADING_SCALE, summarizeMarks, summarizePerformanceEntries } from "../academics";
import { buildClassResultSheet, buildFeeStatementSheet } from "../report-sheets";
import { shouldNotifyGuardianOfAbsence, summarizeAttendance } from "../attendance";
import { getDb, writeAuditLog } from "../db";
import { adjustFeeDue, applyPayment } from "../fee-calculations";
import { assertEligibleClassTeacher, assertRecordRemovable, validateClassCapacity, validateNamedRecordUpdate } from "../management-rules";
import { academicRoles, administrativeRoles, financeRoles, requireRole } from "../permissions";
import { storagePut } from "../storage";
import { hasTimetableConflict } from "../timetable";
import { protectedProcedure, router } from "../_core/trpc";
import { getTenantContext } from "../_core/tenant";
import { ENV } from "../_core/env";
import { createDarajaAdapter, DarajaRequestError, getDarajaConfig, isDarajaCheckoutEnabled, normalizeKenyanPhoneNumber } from "../finance/mpesa";
import { addBillingPeriod, processPendingDarajaCallback } from "../finance/mpesa-callback";
import { getSubscriptionPrice, type PaidBillingPeriod, type PaidSubscriptionPlan } from "../../shared/subscription-pricing";
import { mvpRouter } from "./mvp";
import { issueLocalSetupCode } from "../local-auth";

const schoolRoleSchema = z.enum([
  "user",
  "super_admin",
  "principal",
  "deputy_principal",
  "teacher",
  "class_teacher",
  "bursar",
  "parent",
  "student",
]);

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD dates.");

function toDate(value: string) {
  return new Date(`${value}T00:00:00.000Z`);
}

function dayStamp() {
  return toDate(new Date().toISOString().slice(0, 10));
}

function receiptNumber() {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return `RCPT-${stamp}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
}

async function getOperatingSchool() {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database service is unavailable." });
  const tenant = getTenantContext();
  if (!tenant?.schoolId) throw new TRPCError({ code: "FORBIDDEN", message: "Your account is not assigned to a school." });
  const schoolRows = await db.select().from(schools).where(eq(schools.id, tenant.schoolId)).limit(1);
  const school = schoolRows.find(row => row.id === tenant.schoolId);
  if (!school) throw new TRPCError({ code: "FORBIDDEN", message: "Your school access is unavailable. Contact your school administrator." });
  return { db, school };
}

async function assertAndBindUserToSchool(db: NonNullable<Awaited<ReturnType<typeof getDb>>>, userId: number, schoolId: number) {
  const [account] = await db.select({ id: users.id, role: users.role, schoolId: users.schoolId }).from(users).where(eq(users.id, userId)).limit(1);
  if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "User account not found." });
  if (account.schoolId && account.schoolId !== schoolId) throw new TRPCError({ code: "FORBIDDEN", message: "This account belongs to a different school." });
  if (!account.schoolId) await db.update(users).set({ schoolId }).where(eq(users.id, userId));
  return account;
}

async function platformMonitorAccess(user: typeof users.$inferSelect) {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database service is unavailable." });
  if (user.role !== "super_admin") return { db, allowed: false };
  const isOwnerBootstrap = Boolean(ENV.ownerOpenId) && user.openId === ENV.ownerOpenId;
  if (!user.isPlatformAdmin && !isOwnerBootstrap) return { db, allowed: false };
  if (isOwnerBootstrap && !user.isPlatformAdmin) await db.update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.id));
  return { db, allowed: true };
}

async function getLinkedStudentIds(userId: number, role: string) {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database service is unavailable." });
  const tenant = getTenantContext();
  if (!tenant?.schoolId) return [];
  if (role === "student") {
    const rows = await db.select({ id: students.id }).from(students).where(and(eq(students.userId, userId), eq(students.schoolId, tenant.schoolId)));
    return rows.map(row => row.id);
  }
  if (role === "parent") {
    const rows = await db
      .select({ id: studentGuardians.studentId })
      .from(guardians)
      .innerJoin(studentGuardians, eq(studentGuardians.guardianId, guardians.id))
      .where(and(eq(guardians.userId, userId), eq(guardians.schoolId, tenant.schoolId)));
    return rows.map(row => row.id);
  }
  return [];
}

async function getTeacherForUser(userId: number) {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database service is unavailable." });
  const tenant = getTenantContext();
  if (!tenant?.schoolId) return undefined;
  const [teacher] = await db.select().from(teachers).where(and(eq(teachers.userId, userId), eq(teachers.schoolId, tenant.schoolId))).limit(1);
  return teacher;
}

async function assertTeacherAssignment(userId: number, role: string, classId: number, subjectId?: number) {
  if (administrativeRoles.includes(role as (typeof administrativeRoles)[number])) return;
  if (role !== "teacher" && role !== "class_teacher") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Only assigned teaching staff may complete this academic action." });
  }
  const teacher = await getTeacherForUser(userId);
  if (!teacher) throw new TRPCError({ code: "FORBIDDEN", message: "Your login is not linked to a teacher profile." });
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
  if (role === "class_teacher") {
    const [classRecord] = await db.select({ id: schoolClasses.id }).from(schoolClasses).where(and(eq(schoolClasses.id, classId), eq(schoolClasses.classTeacherId, teacher.id))).limit(1);
    if (classRecord) return;
  }
  const conditions = [eq(teacherAssignments.teacherId, teacher.id), eq(teacherAssignments.classId, classId)];
  if (subjectId) conditions.push(eq(teacherAssignments.subjectId, subjectId));
  const [assignment] = await db.select({ id: teacherAssignments.id }).from(teacherAssignments).where(and(...conditions)).limit(1);
  if (!assignment) throw new TRPCError({ code: "FORBIDDEN", message: "You are not assigned to this class and subject." });
}

async function assertStudentVisibility(userId: number, role: string, studentId: number) {
  if (administrativeRoles.includes(role as (typeof administrativeRoles)[number]) || role === "bursar") return;
  const allowed = await getLinkedStudentIds(userId, role);
  if (!allowed.includes(studentId)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "You may only access records linked to your account." });
  }
}

async function announcementFeedForUser(userId: number, role: string) {
  const { db, school } = await getOperatingSchool();
  const all = await db.select().from(announcements).where(eq(announcements.schoolId, school.id)).orderBy(desc(announcements.publishedAt)).limit(100);
  if (administrativeRoles.includes(role as (typeof administrativeRoles)[number])) return all;
  if (role === "teacher" || role === "class_teacher") return all.filter(item => item.targetScope === "school" || item.targetScope === "teachers");
  const studentIds = await getLinkedStudentIds(userId, role);
  if (studentIds.length === 0) return [];
  const learnerRows = await db
    .select({ classId: students.currentClassId, form: schoolClasses.form })
    .from(students)
    .leftJoin(schoolClasses, eq(students.currentClassId, schoolClasses.id))
    .where(inArray(students.id, studentIds));
  const classIds = learnerRows.map(row => row.classId).filter((id): id is number => id !== null);
  const forms = learnerRows.map(row => row.form).filter((form): form is NonNullable<typeof form> => form !== null);
  return all.filter(item => {
    if (item.targetScope === "school") return true;
    if (role === "parent" && item.targetScope === "parents") return true;
    if (role === "student" && item.targetScope === "students") return true;
    if (item.targetScope === "class" && item.targetClassId && classIds.includes(item.targetClassId)) return true;
    return item.targetScope === "form" && item.targetForm !== null && forms.includes(item.targetForm);
  });
}

export const schoolRouter = router({
  mvp: mvpRouter,
  subscriptionBilling: router({
    configuration: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, ["super_admin", "principal"]);
      const { db, school } = await getOperatingSchool();
      const [subscription] = await db.select().from(schoolSubscriptions).where(eq(schoolSubscriptions.schoolId, school.id)).limit(1);
      const config = getDarajaConfig();
      return {
        checkoutEnabled: isDarajaCheckoutEnabled(config),
        schoolPhone: school.phone ?? "",
        subscription: subscription ? {
          plan: subscription.plan,
          billingPeriod: subscription.billingPeriod,
          currentPeriodStartsAt: subscription.currentPeriodStartsAt?.toISOString() ?? null,
          currentPeriodEndsAt: subscription.currentPeriodEndsAt?.toISOString() ?? null,
          updatedAt: subscription.updatedAt.toISOString(),
        } : null,
      };
    }),
    startCheckout: protectedProcedure.input(z.object({
      plan: z.enum(["Pro", "Enterprise"]),
      billingPeriod: z.enum(["monthly", "annual"]),
      phoneNumber: z.string().trim().min(9).max(24),
      idempotencyKey: z.string().uuid(),
    })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal"]);
      const config = getDarajaConfig();
      if (!isDarajaCheckoutEnabled(config)) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "M-Pesa checkout is not enabled for this environment yet." });
      }
      const { db, school } = await getOperatingSchool();
      let phoneNumber: string;
      try {
        phoneNumber = normalizeKenyanPhoneNumber(input.phoneNumber);
      } catch (error) {
        throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "Enter a valid Kenyan M-Pesa phone number." });
      }

      const amount = getSubscriptionPrice(input.plan, input.billingPeriod);
      const reservation = await db.transaction(async tx => {
        // Serialize attempts for a school across serverless instances. The partial
        // unique index is a second guard against more than one in-flight prompt.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(584291, ${school.id})`);
        const [existingRequest] = await tx.select().from(subscriptionPayments)
          .where(eq(subscriptionPayments.idempotencyKey, input.idempotencyKey)).limit(1);
        if (existingRequest) {
          if (existingRequest.schoolId !== school.id || existingRequest.userId !== ctx.user.id) {
            throw new TRPCError({ code: "CONFLICT", message: "That checkout request key is already in use." });
          }
          if (existingRequest.plan !== input.plan || existingRequest.billingPeriod !== input.billingPeriod || existingRequest.phoneNumber !== phoneNumber) {
            throw new TRPCError({ code: "CONFLICT", message: "A checkout request key cannot be reused for different payment details." });
          }
          return { kind: "existing" as const, payment: existingRequest };
        }

        const [currentSubscription] = await tx.select().from(schoolSubscriptions).where(eq(schoolSubscriptions.schoolId, school.id)).limit(1);
        const now = new Date();
        const activePaidPeriod = currentSubscription
          && currentSubscription.plan !== "Free"
          && (!currentSubscription.currentPeriodEndsAt || currentSubscription.currentPeriodEndsAt > now);
        if (activePaidPeriod && !currentSubscription.currentPeriodEndsAt) {
          throw new TRPCError({ code: "CONFLICT", message: "This paid plan was set by an administrator and has no payment period recorded. Contact your platform administrator before starting another checkout." });
        }
        if (activePaidPeriod && (currentSubscription.plan !== input.plan || currentSubscription.billingPeriod !== input.billingPeriod)) {
          throw new TRPCError({ code: "CONFLICT", message: `Your ${currentSubscription.plan} plan is active until ${currentSubscription.currentPeriodEndsAt?.toLocaleDateString("en-KE")}. To avoid losing paid time, a different plan can be purchased after that date.` });
        }

        const [unfinishedPayment] = await tx.select({ id: subscriptionPayments.id, status: subscriptionPayments.status })
          .from(subscriptionPayments)
          .where(and(eq(subscriptionPayments.schoolId, school.id), inArray(subscriptionPayments.status, ["initiating", "pending", "review_required"])))
          .orderBy(desc(subscriptionPayments.createdAt)).limit(1);
        if (unfinishedPayment) {
          throw new TRPCError({ code: "CONFLICT", message: unfinishedPayment.status === "review_required"
            ? "A previous M-Pesa payment needs administrator review. Do not start another payment yet."
            : "An M-Pesa payment is already in progress. Complete or check that prompt before trying again." });
        }

        const [inserted] = await tx.insert(subscriptionPayments).values({
          schoolId: school.id,
          userId: ctx.user.id,
          plan: input.plan,
          billingPeriod: input.billingPeriod,
          amount,
          currency: "KES",
          phoneNumber,
          idempotencyKey: input.idempotencyKey,
          expectedSubscriptionUpdatedAt: currentSubscription?.updatedAt ?? null,
          status: "initiating",
          updatedAt: now,
        }).onConflictDoNothing({ target: subscriptionPayments.idempotencyKey }).returning({ id: subscriptionPayments.id });
        if (!inserted) throw new TRPCError({ code: "CONFLICT", message: "That checkout request key is already in use." });
        return { kind: "created" as const, paymentId: inserted.id };
      });
      if (reservation.kind === "existing") {
        const existingRequest = reservation.payment;
        return { paymentId: existingRequest.id, status: existingRequest.status, plan: existingRequest.plan, billingPeriod: existingRequest.billingPeriod, amount: existingRequest.amount, currency: existingRequest.currency };
      }

      let result: Awaited<ReturnType<ReturnType<typeof createDarajaAdapter>["initiate"]>>;
      try {
        const adapter = createDarajaAdapter(config);
        result = await adapter.initiate({
          amount,
          phoneNumber,
          accountReference: `SCH${school.id}`,
          transactionDescription: "School plan",
        });
      } catch (error) {
        const retrySafe = error instanceof DarajaRequestError && error.retrySafe;
        const failureStatus = retrySafe ? "failed" : "review_required";
        try {
          await db.update(subscriptionPayments).set({ status: failureStatus, updatedAt: new Date() }).where(eq(subscriptionPayments.id, reservation.paymentId));
        } catch {
          console.error("[M-Pesa] Could not persist a failed/uncertain initiation state.");
        }
        const message = error instanceof Error ? error.message : "M-Pesa could not confirm the payment request. Contact support before retrying.";
        throw new TRPCError({ code: retrySafe ? "BAD_GATEWAY" : "SERVICE_UNAVAILABLE", message });
      }

      const checkoutRequestId = result.checkoutRequestId ?? result.providerReference;
      let finalStatus: "pending" | "succeeded" | "failed" | "review_required" = "pending";
      try {
        const [persisted] = await db.update(subscriptionPayments).set({
          status: "pending",
          checkoutRequestId,
          merchantRequestId: result.merchantRequestId ?? null,
          updatedAt: new Date(),
        }).where(and(eq(subscriptionPayments.id, reservation.paymentId), eq(subscriptionPayments.status, "initiating"))).returning({ id: subscriptionPayments.id });
        if (!persisted) {
          const [current] = await db.select({ status: subscriptionPayments.status }).from(subscriptionPayments)
            .where(eq(subscriptionPayments.id, reservation.paymentId)).limit(1);
          if (current?.status === "succeeded") {
            finalStatus = "succeeded";
            await db.update(subscriptionPayments).set({ checkoutRequestId, merchantRequestId: result.merchantRequestId ?? null, updatedAt: new Date() })
              .where(and(eq(subscriptionPayments.id, reservation.paymentId), eq(subscriptionPayments.status, "succeeded")));
          } else {
            finalStatus = "review_required";
            await db.update(subscriptionPayments).set({
              status: "review_required",
              checkoutRequestId,
              merchantRequestId: result.merchantRequestId ?? null,
              callbackResultDescription: "Provider response arrived after this attempt changed state; administrator reconciliation is required.",
              updatedAt: new Date(),
            }).where(eq(subscriptionPayments.id, reservation.paymentId));
          }
        }
      } catch {
        console.error("[M-Pesa] Safaricom accepted a prompt but its references could not be persisted; callback reconciliation may be required.");
        throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Safaricom may have sent the payment prompt. Check the phone and do not retry; the request is being reconciled." });
      }
      try {
        await processPendingDarajaCallback(checkoutRequestId);
      } catch {
        console.error("[M-Pesa] A stored callback could not be replayed immediately; payment-status polling can retry it.");
      }
      try {
        await writeAuditLog({ actorUserId: ctx.user.id, schoolId: school.id, action: "subscription.payment_prompt_sent", entityType: "subscriptionPayment", entityId: reservation.paymentId, metadata: { plan: input.plan, billingPeriod: input.billingPeriod, amount, currency: "KES" } });
      } catch {
        console.error("[M-Pesa] Payment prompt was sent but its audit log could not be written.");
      }
      if (finalStatus === "review_required") {
        const [current] = await db.select({ status: subscriptionPayments.status }).from(subscriptionPayments)
          .where(eq(subscriptionPayments.id, reservation.paymentId)).limit(1);
        if (current?.status === "succeeded" || current?.status === "failed") finalStatus = current.status;
      }
      return { paymentId: reservation.paymentId, status: finalStatus, plan: input.plan, billingPeriod: input.billingPeriod, amount, currency: "KES" as const };
    }),
    paymentStatus: protectedProcedure.input(z.object({ paymentId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal"]);
      const { db, school } = await getOperatingSchool();
      const [initialPayment] = await db.select({ id: subscriptionPayments.id, checkoutRequestId: subscriptionPayments.checkoutRequestId })
        .from(subscriptionPayments)
        .where(and(eq(subscriptionPayments.id, input.paymentId), eq(subscriptionPayments.schoolId, school.id)))
        .limit(1);
      if (!initialPayment) throw new TRPCError({ code: "NOT_FOUND", message: "Subscription payment not found." });
      if (initialPayment.checkoutRequestId) {
        try {
          await processPendingDarajaCallback(initialPayment.checkoutRequestId);
        } catch {
          console.error("[M-Pesa] A pending callback could not be replayed during status polling.");
        }
      }
      const [payment] = await db.select({ id: subscriptionPayments.id, plan: subscriptionPayments.plan, billingPeriod: subscriptionPayments.billingPeriod, amount: subscriptionPayments.amount, currency: subscriptionPayments.currency, status: subscriptionPayments.status, receiptNumber: subscriptionPayments.receiptNumber, createdAt: subscriptionPayments.createdAt, completedAt: subscriptionPayments.completedAt })
        .from(subscriptionPayments)
        .where(and(eq(subscriptionPayments.id, input.paymentId), eq(subscriptionPayments.schoolId, school.id)))
        .limit(1);
      if (!payment) throw new TRPCError({ code: "NOT_FOUND", message: "Subscription payment not found." });
      return payment;
    }),
  }),
  setup: router({
    status: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const schoolRows = ctx.user.schoolId ? await db.select({ id: schools.id, name: schools.name }).from(schools).where(eq(schools.id, ctx.user.schoolId)).limit(1) : [];
      const school = schoolRows.find(row => row.id === ctx.user.schoolId);
      return { exists: Boolean(school), school };
    }),
    createSchool: protectedProcedure
      .input(z.object({ name: z.string().min(3).max(180), code: z.string().min(2).max(24).transform(value => value.toUpperCase()), phone: z.string().max(20).optional(), email: z.string().email().optional(), county: z.string().max(80).optional() }))
      .mutation(async ({ ctx, input }) => {
        requireRole(ctx.user, ["super_admin"]);
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        if (ctx.user.schoolId) throw new TRPCError({ code: "CONFLICT", message: "Your account is already assigned to a school." });
        await db.insert(schools).values({ ...input, gradeScale: DEFAULT_KENYAN_GRADING_SCALE });
        const [school] = await db.select().from(schools).where(eq(schools.code, input.code)).limit(1);
        if (!school) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "School creation could not be completed." });
        await db.update(users).set({ schoolId: school.id }).where(eq(users.id, ctx.user.id));
        await writeAuditLog({ actorUserId: ctx.user.id, schoolId: school?.id, action: "school.created", entityType: "school", entityId: school?.id, metadata: { code: input.code } });
        return school;
      }),
      updateSchoolCode: protectedProcedure
      .input(z.object({ code: z.string().trim().min(2).max(24).regex(/^[a-z0-9-]+$/i).transform(value => value.toUpperCase()) }))
      .mutation(async ({ ctx, input }) => {
        requireRole(ctx.user, ["super_admin", "principal"]);
        const { db, school } = await getOperatingSchool();
        const existingRows = await db.select({ id: schools.id, code: schools.code }).from(schools).where(eq(schools.code, input.code)).limit(5);
        if (existingRows.some(row => row.id !== school.id && row.code === input.code)) throw new TRPCError({ code: "CONFLICT", message: "That school code is already used by another school." });
        if (school.code === input.code) return { success: true, code: input.code };
        await db.update(schools).set({ code: input.code }).where(eq(schools.id, school.id));
        await writeAuditLog({ actorUserId: ctx.user.id, schoolId: school.id, action: "school.login_code_updated", entityType: "school", entityId: school.id, metadata: { previousCode: school.code, code: input.code } });
        return { success: true, code: input.code };
      }),
      updateSchool: protectedProcedure
      .input(z.object({ name: z.string().min(3).max(180).optional(), phone: z.string().max(20).nullable().optional(), email: z.string().email().nullable().optional(), county: z.string().max(80).nullable().optional(), admissionPrefix: z.string().min(1).max(16).optional(), gradeScale: z.array(z.object({ min: z.number(), max: z.number(), grade: z.string().min(0).max(4), points: z.number().int().min(0).max(20), remark: z.string().max(120).optional() })).optional() }))
      .mutation(async ({ ctx, input }) => {
        requireRole(ctx.user, ["super_admin", "principal"]);
        const { db, school } = await getOperatingSchool();
        await db.update(schools).set(input).where(eq(schools.id, school.id));
        await writeAuditLog({ actorUserId: ctx.user.id, schoolId: school.id, action: "school.updated", entityType: "school", entityId: school.id });
        return { success: true };
      }),
      uploadLogo: protectedProcedure.input(z.object({ fileName: z.string().min(1).max(120), mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]), data: z.string().min(32).max(4_000_000) })).mutation(async ({ ctx, input }) => {
        requireRole(ctx.user, ["super_admin", "principal"]);
        const { db, school } = await getOperatingSchool();
        const bytes = Buffer.from(input.data, "base64");
        if (!bytes.length || bytes.length > 2_000_000) throw new TRPCError({ code: "BAD_REQUEST", message: "Logo must be a valid image no larger than 2 MB." });
        const signatures: Record<string, (data: Buffer) => boolean> = {
          "image/png": data => data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
          "image/jpeg": data => data.subarray(0, 2).equals(Buffer.from([255, 216])),
          "image/webp": data => data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP",
        };
        if (!signatures[input.mimeType](bytes)) throw new TRPCError({ code: "BAD_REQUEST", message: "The uploaded file does not match its image type." });
        const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-80) || "school-logo";
        const { key, url } = await storagePut(`schools/${school.id}/branding/${safeName}`, bytes, input.mimeType);
        await db.update(schools).set({ logoKey: key }).where(eq(schools.id, school.id));
        await writeAuditLog({ actorUserId: ctx.user.id, schoolId: school.id, action: "school.logo_uploaded", entityType: "school", entityId: school.id, metadata: { mimeType: input.mimeType, fileName: safeName, size: bytes.length } });
        return { success: true, logoKey: key, logoUrl: url };
      }),
  }),

  access: router({
    listUsers: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, ["super_admin"]);
      const { db, school } = await getOperatingSchool();
      return db.select({ id: users.id, name: users.name, email: users.email, role: users.role, lastSignedIn: users.lastSignedIn }).from(users).where(eq(users.schoolId, school.id)).orderBy(desc(users.lastSignedIn)).limit(200);
    }),
    assignRole: protectedProcedure.input(z.object({ userId: z.number().int().positive(), role: schoolRoleSchema.exclude(["user"]) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin"]);
      const { db, school } = await getOperatingSchool();
      const account = await assertAndBindUserToSchool(db, input.userId, school.id);
      if (account.schoolId && account.schoolId !== school.id) throw new TRPCError({ code: "FORBIDDEN", message: "This account belongs to a different school." });
      await db.update(users).set({ role: input.role }).where(and(eq(users.id, input.userId), eq(users.schoolId, school.id)));
      await writeAuditLog({ actorUserId: ctx.user.id, schoolId: school.id, action: "user.role_assigned", entityType: "user", entityId: input.userId, metadata: { role: input.role } });
      return { success: true };
    }),
    createUser: protectedProcedure.input(z.object({
      email: z.string().trim().email().max(320),
      name: z.string().trim().min(2).max(160),
      role: schoolRoleSchema.exclude(["user"]),
      admissionNo: z.string().trim().min(1).max(40).optional(),
      employeeNo: z.string().trim().min(1).max(40).optional(),
    }).superRefine((input, refinement) => {
      if (input.role === "student" && !input.admissionNo) refinement.addIssue({ code: "custom", path: ["admissionNo"], message: "Admission number is required for student accounts." });
      if (["teacher", "class_teacher"].includes(input.role) && !input.employeeNo) refinement.addIssue({ code: "custom", path: ["employeeNo"], message: "Employee number is required for teaching accounts." });
      if (input.role !== "student" && input.admissionNo) refinement.addIssue({ code: "custom", path: ["admissionNo"], message: "Admission number is only used for student accounts." });
      if (!["teacher", "class_teacher"].includes(input.role) && input.employeeNo) refinement.addIssue({ code: "custom", path: ["employeeNo"], message: "Employee number is only used for teaching accounts." });
    })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin"]);
      const { db, school } = await getOperatingSchool();
      const email = input.email.toLowerCase();
      const existing = await db.select({ id: users.id }).from(users).where(and(eq(users.schoolId, school.id), eq(users.email, email))).limit(1);
      if (existing.length) throw new TRPCError({ code: "CONFLICT", message: "A user with that email already exists in this school." });
      let linkedProfile: { type: "student" | "teacher"; id: number; label: string } | null = null;
      if (input.role === "student") {
        const [student] = await db.select({ id: students.id, userId: students.userId, admissionNo: students.admissionNo }).from(students).where(and(eq(students.schoolId, school.id), eq(students.admissionNo, input.admissionNo!))).limit(1);
        if (!student) throw new TRPCError({ code: "NOT_FOUND", message: "No student with that admission number exists in this school." });
        if (student.userId) throw new TRPCError({ code: "CONFLICT", message: "This student already has a login account." });
        linkedProfile = { type: "student", id: student.id, label: student.admissionNo };
      }
      if (input.role === "teacher" || input.role === "class_teacher") {
        const [teacher] = await db.select({ id: teachers.id, userId: teachers.userId, employeeNo: teachers.employeeNo }).from(teachers).where(and(eq(teachers.schoolId, school.id), eq(teachers.employeeNo, input.employeeNo!))).limit(1);
        if (!teacher) throw new TRPCError({ code: "NOT_FOUND", message: "No teacher with that employee number exists in this school." });
        if (teacher.userId) throw new TRPCError({ code: "CONFLICT", message: "This teacher already has a login account." });
        linkedProfile = { type: "teacher", id: teacher.id, label: teacher.employeeNo };
      }
      const account = await db.transaction(async tx => {
        const [createdAccount] = await tx.insert(users).values({
          openId: `local_${randomUUID()}`,
          schoolId: school.id,
          name: input.name,
          email,
          loginMethod: "local",
          role: input.role,
        }).returning({ id: users.id, name: users.name, email: users.email, role: users.role });
        if (!createdAccount) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "The user account could not be created." });
        if (linkedProfile?.type === "student") {
          const result = await tx.update(students).set({ userId: createdAccount.id }).where(and(eq(students.id, linkedProfile.id), eq(students.schoolId, school.id), isNull(students.userId)));
          if (result.rowCount !== 1) throw new TRPCError({ code: "CONFLICT", message: "This student already has a login account." });
        }
        if (linkedProfile?.type === "teacher") {
          const result = await tx.update(teachers).set({ userId: createdAccount.id }).where(and(eq(teachers.id, linkedProfile.id), eq(teachers.schoolId, school.id), isNull(teachers.userId)));
          if (result.rowCount !== 1) throw new TRPCError({ code: "CONFLICT", message: "This teacher already has a login account." });
        }
        return createdAccount;
      });
      const setup = await issueLocalSetupCode(account.id);
      await writeAuditLog({ actorUserId: ctx.user.id, schoolId: school.id, action: "user.created", entityType: "user", entityId: account.id, metadata: { email, role: input.role, linkedProfileType: linkedProfile?.type ?? null, linkedProfileId: linkedProfile?.id ?? null, linkedProfileLabel: linkedProfile?.label ?? null, setupCodeExpiresAt: setup.expiresAt.toISOString(), delivery: "school_office" } });
      return { success: true, setupCode: setup.code, setupCodeExpiresAt: setup.expiresAt, user: account, linkedProfile };
    }),
  }),

  platform: router({
    subscriptions: protectedProcedure.query(async ({ ctx }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Subscription management is restricted to designated platform administrators." });
      const rows = await db.select({
        schoolId: schools.id,
        schoolName: schools.name,
        schoolCode: schools.code,
        schoolEmail: schools.email,
        plan: schoolSubscriptions.plan,
        status: schoolSubscriptions.status,
        billingPeriod: schoolSubscriptions.billingPeriod,
        currentPeriodEndsAt: schoolSubscriptions.currentPeriodEndsAt,
        changeNote: schoolSubscriptions.changeNote,
        updatedAt: schoolSubscriptions.updatedAt,
        updatedByName: users.name,
      }).from(schools)
        .leftJoin(schoolSubscriptions, eq(schoolSubscriptions.schoolId, schools.id))
        .leftJoin(users, eq(users.id, schoolSubscriptions.updatedByUserId))
        .orderBy(asc(schools.name));
      await writeAuditLog({ actorUserId: ctx.user.id, action: "platform.subscription_directory_viewed", entityType: "platform", metadata: { schoolCount: rows.length } });
      return rows.map(row => ({
        ...row,
        plan: row.plan ?? "Free" as const,
        status: row.status ?? "active" as const,
        billingPeriod: row.billingPeriod ?? "none" as const,
        isDefaultPlan: row.plan === null,
      }));
    }),
    paymentHistory: protectedProcedure.query(async ({ ctx }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Subscription payment history is restricted to designated platform administrators." });
      const rows = await db.select({
        id: subscriptionPayments.id,
        schoolId: schools.id,
        schoolName: schools.name,
        plan: subscriptionPayments.plan,
        billingPeriod: subscriptionPayments.billingPeriod,
        amount: subscriptionPayments.amount,
        currency: subscriptionPayments.currency,
        status: subscriptionPayments.status,
        checkoutRequestId: subscriptionPayments.checkoutRequestId,
        merchantRequestId: subscriptionPayments.merchantRequestId,
        phoneNumber: subscriptionPayments.phoneNumber,
        receiptNumber: subscriptionPayments.receiptNumber,
        createdAt: subscriptionPayments.createdAt,
        completedAt: subscriptionPayments.completedAt,
      }).from(subscriptionPayments)
        .innerJoin(schools, eq(schools.id, subscriptionPayments.schoolId))
        .orderBy(desc(subscriptionPayments.createdAt))
        .limit(100);
      return rows.map(({ phoneNumber, ...row }) => ({
        ...row,
        phoneLastFour: phoneNumber.slice(-4),
        canResolve: row.status === "review_required"
          || ((row.status === "initiating" || row.status === "pending") && Date.now() - row.createdAt.getTime() >= 15 * 60 * 1000),
      }));
    }),
    resolvePayment: protectedProcedure.input(z.object({
      paymentId: z.number().int().positive(),
      resolution: z.enum(["confirm_paid", "mark_unpaid"]),
      receiptNumber: z.string().trim().min(5).max(32).regex(/^[A-Za-z0-9]+$/).optional(),
      note: z.string().trim().min(8).max(280),
    }).superRefine((value, ctx) => {
      if (value.resolution === "confirm_paid" && !value.receiptNumber) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Enter the verified M-Pesa receipt number.", path: ["receiptNumber"] });
      }
    })).mutation(async ({ ctx, input }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Payment resolution is restricted to designated platform administrators." });
      let checkedCheckoutRequestId: string | null = null;
      let providerQueryVerifiedUnpaid = false;
      if (input.resolution === "mark_unpaid") {
        const [paymentForCheck] = await db.select({ status: subscriptionPayments.status, checkoutRequestId: subscriptionPayments.checkoutRequestId })
          .from(subscriptionPayments).where(eq(subscriptionPayments.id, input.paymentId)).limit(1);
        if (!paymentForCheck) throw new TRPCError({ code: "NOT_FOUND", message: "Subscription payment not found." });
        checkedCheckoutRequestId = paymentForCheck.checkoutRequestId;
        const config = getDarajaConfig();
        if (checkedCheckoutRequestId && isDarajaCheckoutEnabled(config)) {
          let verification: Awaited<ReturnType<ReturnType<typeof createDarajaAdapter>["verify"]>>;
          try {
            verification = await createDarajaAdapter(config).verify(checkedCheckoutRequestId);
          } catch {
            throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Safaricom could not verify this payment. Do not release it; retry the status check or inspect Daraja manually." });
          }
          if (verification.status !== "failed") {
            throw new TRPCError({ code: "CONFLICT", message: verification.status === "confirmed"
              ? "Safaricom reports this payment succeeded. Use the verified-paid resolution with its receipt."
              : "Safaricom still reports this payment as pending. Do not release the checkout yet." });
          }
          providerQueryVerifiedUnpaid = true;
        }
      }
      const now = new Date();
      const result = await db.transaction(async tx => {
        const [payment] = await tx.select().from(subscriptionPayments)
          .where(eq(subscriptionPayments.id, input.paymentId))
          .for("update");
        if (!payment) throw new TRPCError({ code: "NOT_FOUND", message: "Subscription payment not found." });
        if (payment.status !== "initiating" && payment.status !== "pending" && payment.status !== "review_required") {
          throw new TRPCError({ code: "CONFLICT", message: "Only unresolved M-Pesa attempts can be manually resolved." });
        }
        const stale = payment.status === "review_required" || now.getTime() - payment.createdAt.getTime() >= 15 * 60 * 1000;
        if (!stale) throw new TRPCError({ code: "CONFLICT", message: "Allow at least 15 minutes for the M-Pesa response before resolving an in-progress attempt." });

        if (input.resolution === "mark_unpaid") {
          if (payment.checkoutRequestId !== checkedCheckoutRequestId) {
            throw new TRPCError({ code: "CONFLICT", message: "The provider reference changed while the status was being verified. Refresh and verify again." });
          }
          await tx.update(subscriptionPayments).set({
            status: "failed",
            callbackResultDescription: `Platform admin verified no payment: ${input.note}`,
            completedAt: now,
            updatedAt: now,
          }).where(eq(subscriptionPayments.id, payment.id));
          await tx.insert(auditLogs).values({
            schoolId: payment.schoolId,
            actorUserId: ctx.user.id,
            action: "platform.subscription_payment_marked_unpaid",
            entityType: "subscriptionPayment",
            entityId: String(payment.id),
            metadata: { previousStatus: payment.status, note: input.note, verifiedExternally: true, providerQueryVerified: providerQueryVerifiedUnpaid },
          });
          return { paymentId: payment.id, schoolId: payment.schoolId, status: "failed" as const, resolution: input.resolution };
        }

        const receiptNumber = input.receiptNumber!.toUpperCase();
        const [receiptOwner] = await tx.select({ id: subscriptionPayments.id }).from(subscriptionPayments)
          .where(eq(subscriptionPayments.receiptNumber, receiptNumber)).limit(1);
        if (receiptOwner && receiptOwner.id !== payment.id) {
          throw new TRPCError({ code: "CONFLICT", message: "That M-Pesa receipt is already associated with another payment." });
        }
        const [currentSubscription] = await tx.select().from(schoolSubscriptions)
          .where(eq(schoolSubscriptions.schoolId, payment.schoolId))
          .for("update");
        const currentPeriodEnd = currentSubscription?.currentPeriodEndsAt;
        const continuation = currentSubscription
          && currentSubscription.plan === payment.plan
          && currentSubscription.billingPeriod === payment.billingPeriod
          && currentPeriodEnd
          && currentPeriodEnd > now;
        const periodStartsAt = continuation ? currentPeriodEnd : now;
        const periodEndsAt = addBillingPeriod(periodStartsAt, payment.billingPeriod);
        const adminNote = `Manually verified M-Pesa receipt ${receiptNumber}: ${input.note}`;

        await tx.update(subscriptionPayments).set({
          status: "succeeded",
          receiptNumber,
          callbackResultDescription: adminNote,
          completedAt: now,
          updatedAt: now,
        }).where(eq(subscriptionPayments.id, payment.id));
        await tx.insert(schoolSubscriptions).values({
          schoolId: payment.schoolId,
          plan: payment.plan,
          status: "active",
          billingPeriod: payment.billingPeriod,
          updatedByUserId: ctx.user.id,
          changeNote: adminNote,
          currentPeriodStartsAt: periodStartsAt,
          currentPeriodEndsAt: periodEndsAt,
          updatedAt: now,
        }).onConflictDoUpdate({
          target: schoolSubscriptions.schoolId,
          set: {
            plan: payment.plan,
            status: "active",
            billingPeriod: payment.billingPeriod,
            updatedByUserId: ctx.user.id,
            changeNote: adminNote,
            currentPeriodStartsAt: periodStartsAt,
            currentPeriodEndsAt: periodEndsAt,
            updatedAt: now,
          },
        });
        await tx.insert(auditLogs).values({
          schoolId: payment.schoolId,
          actorUserId: ctx.user.id,
          action: "platform.subscription_payment_manually_confirmed",
          entityType: "subscriptionPayment",
          entityId: String(payment.id),
          metadata: { plan: payment.plan, billingPeriod: payment.billingPeriod, amount: payment.amount, currency: payment.currency, receiptNumber, note: input.note, verifiedExternally: true },
        });
        return { paymentId: payment.id, schoolId: payment.schoolId, status: "succeeded" as const, resolution: input.resolution };
      });
      return result;
    }),
    setSubscriptionPlan: protectedProcedure.input(z.object({
      schoolId: z.number().int().positive(),
      plan: z.enum(["Free", "Pro", "Enterprise"]),
      billingPeriod: z.enum(["none", "monthly", "annual"]),
      changeNote: z.string().trim().min(3).max(280),
    }).refine(value => value.plan === "Free" ? value.billingPeriod === "none" : value.billingPeriod !== "none", {
      message: "Choose monthly or annual billing for paid plans, and no billing period for Free.",
      path: ["billingPeriod"],
    })).mutation(async ({ ctx, input }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Subscription changes are restricted to designated platform administrators." });
      const [school] = await db.select({ id: schools.id, name: schools.name }).from(schools).where(eq(schools.id, input.schoolId)).limit(1);
      if (!school) throw new TRPCError({ code: "NOT_FOUND", message: "School account not found." });
      const [previous] = await db.select({ plan: schoolSubscriptions.plan, billingPeriod: schoolSubscriptions.billingPeriod }).from(schoolSubscriptions).where(eq(schoolSubscriptions.schoolId, school.id)).limit(1);
      const now = new Date();
      await db.insert(schoolSubscriptions).values({
        schoolId: school.id,
        plan: input.plan,
        status: "active",
        billingPeriod: input.billingPeriod,
        updatedByUserId: ctx.user.id,
        changeNote: input.changeNote,
        currentPeriodStartsAt: null,
        currentPeriodEndsAt: null,
        updatedAt: now,
      }).onConflictDoUpdate({
        target: schoolSubscriptions.schoolId,
        set: { plan: input.plan, status: "active", billingPeriod: input.billingPeriod, updatedByUserId: ctx.user.id, changeNote: input.changeNote, currentPeriodStartsAt: null, currentPeriodEndsAt: null, updatedAt: now },
      });
      await writeAuditLog({ actorUserId: ctx.user.id, action: "platform.subscription_plan_changed", entityType: "schoolSubscription", entityId: school.id, schoolId: school.id, metadata: {
        schoolName: school.name,
        previousPlan: previous?.plan ?? "Free",
        previousBillingPeriod: previous?.billingPeriod ?? "none",
        plan: input.plan,
        billingPeriod: input.billingPeriod,
        changeNote: input.changeNote,
        paymentCollected: false,
        changeType: "manual_admin_change",
      } });
      return { success: true, schoolId: school.id, plan: input.plan, billingPeriod: input.billingPeriod, effectiveAt: now };
    }),
    access: protectedProcedure.query(async ({ ctx }) => {
      const { allowed } = await platformMonitorAccess(ctx.user);
      return { allowed };
    }),
    administrators: protectedProcedure.query(async ({ ctx }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Platform administrator management is restricted to designated platform administrators." });
      const rows = await db
        .select({ id: users.id, name: users.name, email: users.email, role: users.role, schoolId: users.schoolId, isPlatformAdmin: users.isPlatformAdmin, lastSignedIn: users.lastSignedIn, createdAt: users.createdAt })
        .from(users)
        .where(eq(users.role, "super_admin"))
        .orderBy(asc(users.name), asc(users.email))
        .limit(200);
      const accounts = rows
        .filter(row => row.role === "super_admin")
        .map(row => ({ id: row.id, name: row.name, email: row.email, role: row.role, hasSchoolAssignment: Boolean(row.schoolId), isPlatformAdmin: row.isPlatformAdmin, lastSignedIn: row.lastSignedIn, createdAt: row.createdAt }));
      const administrators = accounts.filter(row => row.isPlatformAdmin);
      const eligibleAccounts = accounts.filter(row => !row.isPlatformAdmin);
      await writeAuditLog({ actorUserId: ctx.user.id, action: "platform.admin_management_viewed", entityType: "platform", metadata: { administratorCount: administrators.length, eligibleCount: eligibleAccounts.length } });
      return { administrators, eligibleAccounts };
    }),
    designateAdministrator: protectedProcedure.input(z.object({ userId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Platform administrator management is restricted to designated platform administrators." });
      const rows = await db.select({ id: users.id, role: users.role, isPlatformAdmin: users.isPlatformAdmin }).from(users).where(eq(users.id, input.userId)).limit(1);
      const account = rows.find(row => row.id === input.userId);
      if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "User account not found." });
      if (account.role !== "super_admin") throw new TRPCError({ code: "FORBIDDEN", message: "Only Super Administrator accounts can be designated as platform administrators." });
      if (account.isPlatformAdmin) return { success: true, changed: false };
      await db.update(users).set({ isPlatformAdmin: true }).where(eq(users.id, account.id));
      await writeAuditLog({ actorUserId: ctx.user.id, action: "platform.administrator_designated", entityType: "user", entityId: account.id, metadata: { targetRole: account.role } });
      return { success: true, changed: true };
    }),
    revokeAdministrator: protectedProcedure.input(z.object({ userId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Platform administrator management is restricted to designated platform administrators." });
      if (input.userId === ctx.user.id) throw new TRPCError({ code: "BAD_REQUEST", message: "You cannot revoke your own platform administrator access." });
      const rows = await db.select({ id: users.id, openId: users.openId, role: users.role, isPlatformAdmin: users.isPlatformAdmin }).from(users).where(eq(users.id, input.userId)).limit(1);
      const account = rows.find(row => row.id === input.userId);
      if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "User account not found." });
      if (ENV.ownerOpenId && account.openId === ENV.ownerOpenId) throw new TRPCError({ code: "FORBIDDEN", message: "The platform owner designation cannot be revoked." });
      if (account.role !== "super_admin" || !account.isPlatformAdmin) throw new TRPCError({ code: "BAD_REQUEST", message: "This account is not a current platform administrator." });
      await db.update(users).set({ isPlatformAdmin: false }).where(eq(users.id, account.id));
      await writeAuditLog({ actorUserId: ctx.user.id, action: "platform.administrator_revoked", entityType: "user", entityId: account.id, metadata: { targetRole: account.role } });
      return { success: true };
    }),
    registerSchool: protectedProcedure
      .input(z.object({ name: z.string().min(3).max(180), code: z.string().min(2).max(24).transform(value => value.trim().toUpperCase()), phone: z.string().max(20).optional(), email: z.string().email().optional(), county: z.string().max(80).optional() }))
      .mutation(async ({ ctx, input }) => {
        const { db, allowed } = await platformMonitorAccess(ctx.user);
        if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "School registration is restricted to designated platform administrators." });
        const existingRows = await db.select({ id: schools.id, code: schools.code }).from(schools).where(eq(schools.code, input.code)).limit(1);
        if (existingRows.some(school => school.code === input.code)) throw new TRPCError({ code: "CONFLICT", message: "A school with this code is already registered." });
        await db.insert(schools).values({ ...input, gradeScale: DEFAULT_KENYAN_GRADING_SCALE });
        const createdRows = await db.select({ id: schools.id, name: schools.name, code: schools.code, county: schools.county, createdAt: schools.createdAt }).from(schools).where(eq(schools.code, input.code)).limit(1);
        const school = createdRows.find(row => row.code === input.code);
        if (!school) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "School registration could not be completed." });
        await writeAuditLog({ actorUserId: ctx.user.id, schoolId: school.id, action: "platform.school_registered", entityType: "school", entityId: school.id, metadata: { code: school.code } });
        return school;
      }),
    assignUnassignedAccount: protectedProcedure
      .input(z.object({ schoolId: z.number().int().positive(), userId: z.number().int().positive(), role: schoolRoleSchema.exclude(["user"]) }))
      .mutation(async ({ ctx, input }) => {
        const { db, allowed } = await platformMonitorAccess(ctx.user);
        if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "School account assignment is restricted to designated platform administrators." });
        const schoolRows = await db.select({ id: schools.id, name: schools.name, code: schools.code }).from(schools).where(eq(schools.id, input.schoolId)).limit(1);
        const school = schoolRows.find(row => row.id === input.schoolId);
        if (!school) throw new TRPCError({ code: "NOT_FOUND", message: "Target school was not found." });
        const accountRows = await db.select({ id: users.id, schoolId: users.schoolId, role: users.role }).from(users).where(eq(users.id, input.userId)).limit(1);
        const account = accountRows.find(row => row.id === input.userId);
        if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "User account not found." });
        if (account.schoolId) throw new TRPCError({ code: "FORBIDDEN", message: "This account is already assigned to a school and cannot be reassigned here." });
        await db.update(users).set({ schoolId: school.id, role: input.role }).where(and(eq(users.id, account.id), isNull(users.schoolId)));
        await writeAuditLog({ actorUserId: ctx.user.id, schoolId: school.id, action: "platform.unassigned_account_assigned", entityType: "user", entityId: account.id, metadata: { role: input.role, schoolCode: school.code } });
        return { success: true };
      }),
    dashboard: protectedProcedure.query(async ({ ctx }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Platform monitoring is restricted to designated platform administrators." });
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const [userStats] = await db.select({
        total: count(),
        active: count(sql`case when ${users.disabledAt} is null then 1 end`),
        suspended: count(sql`case when ${users.disabledAt} is not null then 1 end`),
        activeLast30Days: count(sql`case when ${users.lastSignedIn} >= now() - interval '30 days' then 1 end`),
      }).from(users);
      const roleRows = await db.select({ role: users.role, total: count() }).from(users).groupBy(users.role).orderBy(asc(users.role));
      const [schoolStats] = await db.select({ total: count() }).from(schools);
      const [unassignedStats] = await db.select({ total: count() }).from(users).where(isNull(users.schoolId));
      const [failedStats] = await db.select({ total: count() }).from(auditLogs).where(and(eq(auditLogs.action, "auth.local_login_failed"), gte(auditLogs.createdAt, since)));
      const recentActivity = await db.select({
        id: auditLogs.id,
        action: auditLogs.action,
        entityType: auditLogs.entityType,
        entityId: auditLogs.entityId,
        actorName: users.name,
        createdAt: auditLogs.createdAt,
      }).from(auditLogs).leftJoin(users, eq(users.id, auditLogs.actorUserId)).orderBy(desc(auditLogs.createdAt)).limit(12);
      await writeAuditLog({ actorUserId: ctx.user.id, action: "platform.dashboard_viewed", entityType: "platform" });
      return {
        totals: {
          users: Number(userStats?.total ?? 0),
          activeUsers: Number(userStats?.active ?? 0),
          suspendedUsers: Number(userStats?.suspended ?? 0),
          activeLast30Days: Number(userStats?.activeLast30Days ?? 0),
          schools: Number(schoolStats?.total ?? 0),
          unassignedAccounts: Number(unassignedStats?.total ?? 0),
          failedLogins24h: Number(failedStats?.total ?? 0),
          platformAdministrators: Number(roleRows.length ? (await db.select({ total: count() }).from(users).where(and(eq(users.role, "super_admin"), eq(users.isPlatformAdmin, true))))[0]?.total ?? 0 : 0),
        },
        roles: roleRows.map(row => ({ role: row.role, total: Number(row.total ?? 0) })),
        recentActivity,
        health: { database: "healthy" as const, checkedAt: new Date() },
      };
    }),
    users: protectedProcedure.input(z.object({
      query: z.string().trim().max(120).optional(),
      role: z.enum(["user", "super_admin", "principal", "deputy_principal", "teacher", "class_teacher", "bursar", "parent", "student"]).optional(),
      status: z.enum(["active", "suspended"]).optional(),
      schoolId: z.number().int().positive().optional(),
      createdAfter: z.coerce.date().optional(),
      createdBefore: z.coerce.date().optional(),
      page: z.number().int().min(1).default(1),
      pageSize: z.number().int().min(1).max(100).default(25),
    })).query(async ({ ctx, input }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Global user management is restricted to designated platform administrators." });
      const filters = [
        input.role ? eq(users.role, input.role) : undefined,
        input.status === "active" ? isNull(users.disabledAt) : input.status === "suspended" ? isNotNull(users.disabledAt) : undefined,
        input.schoolId ? eq(users.schoolId, input.schoolId) : undefined,
        input.createdAfter ? gte(users.createdAt, input.createdAfter) : undefined,
        input.createdBefore ? lt(users.createdAt, input.createdBefore) : undefined,
        input.query ? or(ilike(users.name, `%${input.query}%`), ilike(users.email, `%${input.query}%`)) : undefined,
      ].filter(Boolean);
      const where = filters.length ? and(...filters) : undefined;
      const [totalRow] = await db.select({ total: count() }).from(users).where(where);
      const rows = await db.select({ id: users.id, name: users.name, email: users.email, role: users.role, schoolId: users.schoolId, schoolName: schools.name, isPlatformAdmin: users.isPlatformAdmin, createdAt: users.createdAt, lastSignedIn: users.lastSignedIn, disabledAt: users.disabledAt })
        .from(users).leftJoin(schools, eq(users.schoolId, schools.id)).where(where).orderBy(desc(users.createdAt)).limit(input.pageSize).offset((input.page - 1) * input.pageSize);
      await writeAuditLog({ actorUserId: ctx.user.id, action: "platform.user_directory_viewed", entityType: "platform", metadata: { page: input.page, pageSize: input.pageSize } });
      return { rows, total: Number(totalRow?.total ?? 0), page: input.page, pageSize: input.pageSize };
    }),
    setUserRole: protectedProcedure.input(z.object({ userId: z.number().int().positive(), role: schoolRoleSchema.exclude(["super_admin"]) })).mutation(async ({ ctx, input }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Global user management is restricted to designated platform administrators." });
      const [target] = await db.select({ id: users.id, role: users.role, schoolId: users.schoolId, isPlatformAdmin: users.isPlatformAdmin }).from(users).where(eq(users.id, input.userId)).limit(1);
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "User account not found." });
      if (target.role === "super_admin" || target.isPlatformAdmin) throw new TRPCError({ code: "FORBIDDEN", message: "Super Administrator and platform-admin privileges are managed separately and cannot be changed here." });
      await db.update(users).set({ role: input.role, updatedAt: new Date() }).where(eq(users.id, target.id));
      await writeAuditLog({ actorUserId: ctx.user.id, schoolId: target.schoolId, action: "platform.user_role_changed", entityType: "user", entityId: target.id, metadata: { previousRole: target.role, role: input.role } });
      return { success: true };
    }),
    setUserStatus: protectedProcedure.input(z.object({ userId: z.number().int().positive(), suspended: z.boolean(), reason: z.string().trim().max(255).optional() })).mutation(async ({ ctx, input }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Global user management is restricted to designated platform administrators." });
      if (input.userId === ctx.user.id && input.suspended) throw new TRPCError({ code: "BAD_REQUEST", message: "You cannot suspend your own account." });
      const [target] = await db.select({ id: users.id, role: users.role, schoolId: users.schoolId, isPlatformAdmin: users.isPlatformAdmin, disabledAt: users.disabledAt }).from(users).where(eq(users.id, input.userId)).limit(1);
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "User account not found." });
      if (target.role === "super_admin" || target.isPlatformAdmin) throw new TRPCError({ code: "FORBIDDEN", message: "Super Administrator and platform-admin accounts require the dedicated protected access workflow." });
      if (input.suspended && !target.disabledAt) await db.update(users).set({ disabledAt: new Date(), disabledReason: input.reason || "Suspended by platform administrator", updatedAt: new Date() }).where(eq(users.id, target.id));
      if (!input.suspended && target.disabledAt) await db.update(users).set({ disabledAt: null, disabledReason: null, updatedAt: new Date() }).where(eq(users.id, target.id));
      await writeAuditLog({ actorUserId: ctx.user.id, schoolId: target.schoolId, action: input.suspended ? "platform.user_suspended" : "platform.user_reinstated", entityType: "user", entityId: target.id, metadata: { reason: input.suspended ? input.reason ?? "" : undefined } });
      return { success: true, suspended: input.suspended };
    }),
    auditEvents: protectedProcedure.input(z.object({
      query: z.string().trim().max(120).optional(),
      actorUserId: z.number().int().positive().optional(),
      from: z.coerce.date().optional(),
      to: z.coerce.date().optional(),
      page: z.number().int().min(1).default(1),
      pageSize: z.number().int().min(1).max(100).default(25),
    })).query(async ({ ctx, input }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Platform audit review is restricted to designated platform administrators." });
      const filters = [
        input.query ? ilike(auditLogs.action, `%${input.query}%`) : undefined,
        input.actorUserId ? eq(auditLogs.actorUserId, input.actorUserId) : undefined,
        input.from ? gte(auditLogs.createdAt, input.from) : undefined,
        input.to ? lt(auditLogs.createdAt, input.to) : undefined,
      ].filter(Boolean);
      const where = filters.length ? and(...filters) : undefined;
      const [totalRow] = await db.select({ total: count() }).from(auditLogs).where(where);
      const rows = await db.select({ id: auditLogs.id, action: auditLogs.action, entityType: auditLogs.entityType, entityId: auditLogs.entityId, actorUserId: auditLogs.actorUserId, actorName: users.name, schoolId: auditLogs.schoolId, createdAt: auditLogs.createdAt })
        .from(auditLogs).leftJoin(users, eq(users.id, auditLogs.actorUserId)).where(where).orderBy(desc(auditLogs.createdAt)).limit(input.pageSize).offset((input.page - 1) * input.pageSize);
      return { rows, total: Number(totalRow?.total ?? 0), page: input.page, pageSize: input.pageSize };
    }),
    overview: protectedProcedure.query(async ({ ctx }) => {
      const { db, allowed } = await platformMonitorAccess(ctx.user);
      if (!allowed) throw new TRPCError({ code: "FORBIDDEN", message: "Platform monitoring is restricted to designated platform administrators." });
      const schoolRows = await db
        .select({
          id: schools.id,
          name: schools.name,
          code: schools.code,
          county: schools.county,
          createdAt: schools.createdAt,
          registeredUsers: sql<number>`count(${users.id})`,
          activeUsers: sql<number>`count(${users.id}) filter (where ${users.lastSignedIn} >= now() - interval '30 days')`,
        })
        .from(schools)
        .leftJoin(users, eq(users.schoolId, schools.id))
        .groupBy(schools.id, schools.name, schools.code, schools.county, schools.createdAt)
        .orderBy(desc(schools.createdAt));
      const unassignedAccounts = await db
        .select({ id: users.id, name: users.name, email: users.email, role: users.role, lastSignedIn: users.lastSignedIn, createdAt: users.createdAt })
        .from(users)
        .where(isNull(users.schoolId))
        .orderBy(desc(users.lastSignedIn))
        .limit(100);
      const monitoredSchools = schoolRows.map(row => ({ ...row, registeredUsers: Number(row.registeredUsers ?? 0), activeUsers: Number(row.activeUsers ?? 0) }));
      await writeAuditLog({ actorUserId: ctx.user.id, action: "platform.monitor_viewed", entityType: "platform", metadata: { schoolCount: monitoredSchools.length, unassignedCount: unassignedAccounts.length } });
      return {
        totals: {
          schools: monitoredSchools.length,
          registeredUsers: monitoredSchools.reduce((sum, row) => sum + row.registeredUsers, 0) + unassignedAccounts.length,
          activeUsers: monitoredSchools.reduce((sum, row) => sum + row.activeUsers, 0),
          unassignedAccounts: unassignedAccounts.length,
        },
        schools: monitoredSchools,
        unassignedAccounts,
      };
    }),
  }),

  dashboard: protectedProcedure.query(async ({ ctx }) => {
    requireRole(ctx.user, ["super_admin", "principal", "deputy_principal", "bursar", "teacher", "class_teacher", "parent", "student"]);
    const { db, school } = await getOperatingSchool();
    const today = dayStamp();
    if (ctx.user.role === "parent" || ctx.user.role === "student") {
      const studentIds = await getLinkedStudentIds(ctx.user.id, ctx.user.role);
      const [linkedLearners, attendanceRows, feeRows, resultRows] = await Promise.all([
        studentIds.length ? db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo, form: schoolClasses.form, stream: schoolClasses.stream }).from(students).leftJoin(schoolClasses, eq(students.currentClassId, schoolClasses.id)).where(and(eq(students.schoolId, school.id), inArray(students.id, studentIds))).orderBy(asc(students.lastName), asc(students.firstName)).limit(20) : [],
        studentIds.length ? db.select({ studentId: students.id, firstName: students.firstName, lastName: students.lastName, status: attendanceRecords.status, date: attendanceRecords.attendanceDate }).from(attendanceRecords).innerJoin(students, eq(attendanceRecords.studentId, students.id)).where(and(eq(students.schoolId, school.id), inArray(students.id, studentIds))).orderBy(desc(attendanceRecords.attendanceDate)).limit(7) : [],
        studentIds.length ? db.select({ amountDue: studentFeeAccounts.amountDue, amountPaid: studentFeeAccounts.amountPaid, studentId: studentFeeAccounts.studentId }).from(studentFeeAccounts).where(inArray(studentFeeAccounts.studentId, studentIds)) : [],
        studentIds.length ? db.select({ score: marks.score, grade: marks.grade, studentId: marks.studentId }).from(marks).where(inArray(marks.studentId, studentIds)).orderBy(desc(marks.enteredAt)).limit(10) : [],
      ]);
      const balance = feeRows.reduce((sum, row) => sum + Number(row.amountDue) - Number(row.amountPaid), 0);
      return { kind: "portal" as const, linkedStudentCount: studentIds.length, linkedLearners, feeBalance: balance, recentAttendance: attendanceRows, recentResults: resultRows, announcements: await announcementFeedForUser(ctx.user.id, ctx.user.role) };
    }

    const [studentCount, teacherCount, classCount, attendanceCount, paymentSum, outstandingRows, recentPaymentRows, recentMarkRows] = await Promise.all([
      db.select({ count: sql<number>`count(*)` }).from(students).where(and(eq(students.schoolId, school.id), eq(students.status, "active"))),
      db.select({ count: sql<number>`count(*)` }).from(teachers).where(and(eq(teachers.schoolId, school.id), eq(teachers.employmentStatus, "active"))),
      db.select({ count: sql<number>`count(*)` }).from(schoolClasses).where(and(eq(schoolClasses.schoolId, school.id), eq(schoolClasses.isActive, true))),
      db.select({ count: sql<number>`count(*)` }).from(attendanceRecords).where(eq(attendanceRecords.attendanceDate, today)),
      db.select({ amount: sql<string>`coalesce(sum(${payments.amount}), 0)` }).from(payments).innerJoin(students, eq(payments.studentId, students.id)).where(eq(students.schoolId, school.id)),
      db.select({ due: studentFeeAccounts.amountDue, paid: studentFeeAccounts.amountPaid }).from(studentFeeAccounts).innerJoin(students, eq(studentFeeAccounts.studentId, students.id)).where(eq(students.schoolId, school.id)),
      db.select({ id: payments.id, amount: payments.amount, method: payments.method, receiptNo: payments.receiptNo, paymentDate: payments.paymentDate, firstName: students.firstName, lastName: students.lastName }).from(payments).innerJoin(students, eq(payments.studentId, students.id)).where(eq(students.schoolId, school.id)).orderBy(desc(payments.createdAt)).limit(6),
      db.select({ id: marks.id, grade: marks.grade, score: marks.score, maxMarks: assessments.maxMarks, assessment: assessments.title, subject: subjects.name, subjectCode: subjects.code, classForm: schoolClasses.form, classStream: schoolClasses.stream, firstName: students.firstName, lastName: students.lastName }).from(marks).innerJoin(assessments, eq(marks.assessmentId, assessments.id)).innerJoin(students, eq(marks.studentId, students.id)).innerJoin(subjects, eq(marks.subjectId, subjects.id)).leftJoin(schoolClasses, eq(assessments.classId, schoolClasses.id)).where(eq(students.schoolId, school.id)).orderBy(desc(marks.enteredAt)).limit(6),
    ]);
    const outstanding = outstandingRows.reduce((sum, row) => sum + Math.max(0, Number(row.due) - Number(row.paid)), 0);
    return {
      kind: "staff" as const,
      school,
      kpis: { students: Number(studentCount[0]?.count ?? 0), teachers: Number(teacherCount[0]?.count ?? 0), activeClasses: Number(classCount[0]?.count ?? 0), todayAttendance: Number(attendanceCount[0]?.count ?? 0), feeCollection: Number(paymentSum[0]?.amount ?? 0), outstandingFees: outstanding },
      recentPayments: recentPaymentRows,
      recentAcademicActivity: recentMarkRows,
      announcements: await announcementFeedForUser(ctx.user.id, ctx.user.role),
    };
  }),

  accountStatus: router({
    set: protectedProcedure.input(z.object({ accountType: z.enum(["student", "teacher"]), accountId: z.number().int().positive(), disabled: z.boolean(), reason: z.string().trim().max(255).optional() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal"]);
      const { db, school } = await getOperatingSchool();
      const reason = normalizeSuspensionReason(input.reason);
      if (input.accountType === "student") {
        const [student] = await db.select().from(students).where(and(eq(students.id, input.accountId), eq(students.schoolId, school.id))).limit(1);
        if (!student) throw new TRPCError({ code: "NOT_FOUND", message: "Student account not found in this school." });
        if (student.userId) {
          const [target] = await db.select({ id: users.id, role: users.role }).from(users).where(and(eq(users.id, student.userId), eq(users.schoolId, school.id))).limit(1);
          if (target && ["super_admin", "principal", "deputy_principal"].includes(target.role)) throw new TRPCError({ code: "FORBIDDEN", message: "Privileged administrator accounts cannot be disabled here." });
          await db.update(users).set({ disabledAt: input.disabled ? new Date() : null, disabledReason: input.disabled ? reason : null }).where(and(eq(users.id, student.userId), eq(users.schoolId, school.id)));
        }
        await db.update(students).set({ disabledAt: input.disabled ? new Date() : null, disabledReason: input.disabled ? reason : null }).where(and(eq(students.id, student.id), eq(students.schoolId, school.id)));
        await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: input.disabled ? "student.account_disabled" : "student.account_enabled", entityType: "student", entityId: student.id, metadata: { reason: input.disabled ? reason : null } });
        return { success: true, accountType: input.accountType, accountId: student.id, disabled: input.disabled };
      }
      const [teacher] = await db.select().from(teachers).where(and(eq(teachers.id, input.accountId), eq(teachers.schoolId, school.id))).limit(1);
      if (!teacher) throw new TRPCError({ code: "NOT_FOUND", message: "Teacher account not found in this school." });
      if (teacher.userId) {
        const [target] = await db.select({ id: users.id, role: users.role }).from(users).where(and(eq(users.id, teacher.userId), eq(users.schoolId, school.id))).limit(1);
        if (target && ["super_admin", "principal", "deputy_principal"].includes(target.role)) throw new TRPCError({ code: "FORBIDDEN", message: "Privileged administrator accounts cannot be disabled here." });
        await db.update(users).set({ disabledAt: input.disabled ? new Date() : null, disabledReason: input.disabled ? reason : null }).where(and(eq(users.id, teacher.userId), eq(users.schoolId, school.id)));
      }
      await db.update(teachers).set({ disabledAt: input.disabled ? new Date() : null, disabledReason: input.disabled ? reason : null }).where(and(eq(teachers.id, teacher.id), eq(teachers.schoolId, school.id)));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: input.disabled ? "teacher.account_disabled" : "teacher.account_enabled", entityType: "teacher", entityId: teacher.id, metadata: { reason: input.disabled ? reason : null } });
      return { success: true, accountType: input.accountType, accountId: teacher.id, disabled: input.disabled };
    }),
  }),

  students: router({
    list: protectedProcedure.input(z.object({ query: z.string().max(80).optional(), classId: z.number().int().positive().optional(), status: z.enum(["active", "transferred", "completed", "inactive"]).optional(), emailStatus: z.enum(["all", "linked", "missing"]).default("all") }).optional()).query(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal", "teacher", "class_teacher", "bursar"]);
      const { db, school } = await getOperatingSchool();
      const filters = [eq(students.schoolId, school.id)];
      if (ctx.user.role === "teacher" || ctx.user.role === "class_teacher") {
        const teacher = await getTeacherForUser(ctx.user.id);
        if (!teacher) return [];
        const assignedClasses = await db.select({ classId: teacherAssignments.classId }).from(teacherAssignments).where(eq(teacherAssignments.teacherId, teacher.id));
        const leadClasses = await db.select({ id: schoolClasses.id }).from(schoolClasses).where(eq(schoolClasses.classTeacherId, teacher.id));
        const scopedClassIds = Array.from(new Set([...assignedClasses.map(row => row.classId), ...leadClasses.map(row => row.id)]));
        if (!scopedClassIds.length) return [];
        filters.push(inArray(students.currentClassId, scopedClassIds));
      }
      if (input?.classId) filters.push(eq(students.currentClassId, input.classId));
      if (input?.status) filters.push(eq(students.status, input.status));
      if (input?.emailStatus === "linked") filters.push(isNotNull(students.email));
      if (input?.emailStatus === "missing") filters.push(isNull(students.email));
      const base = and(...filters);
      const matcher = input?.query?.trim();
      return db
        .select({ id: students.id, admissionNo: students.admissionNo, firstName: students.firstName, middleName: students.middleName, lastName: students.lastName, email: students.email, status: students.status, disabledAt: students.disabledAt, disabledReason: students.disabledReason, form: schoolClasses.form, stream: schoolClasses.stream, classId: students.currentClassId })
        .from(students)
        .leftJoin(schoolClasses, eq(students.currentClassId, schoolClasses.id))
        .where(matcher ? and(base, or(like(students.firstName, `%${matcher}%`), like(students.lastName, `%${matcher}%`), like(students.admissionNo, `%${matcher}%`), like(students.email, `%${matcher}%`))) : base)
        .orderBy(asc(students.lastName), asc(students.firstName))
        .limit(200);
    }),
    create: protectedProcedure.input(z.object({ firstName: z.string().min(1).max(80), middleName: z.string().max(80).optional(), lastName: z.string().min(1).max(80), gender: z.enum(["female", "male", "other", "undisclosed"]).default("undisclosed"), dateOfBirth: dateSchema.optional(), phone: z.string().max(20).optional(), email: z.string().email().optional(), classId: z.number().int().positive().optional(), enrolledOn: dateSchema, guardian: z.object({ firstName: z.string().min(1).max(80), lastName: z.string().min(1).max(80), relationship: z.string().min(1).max(40), phone: z.string().min(7).max(20), email: z.string().email().optional() }).optional(), subjectIds: z.array(z.number().int().positive()).max(20).optional() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      const count = await db.select({ count: sql<number>`count(*)` }).from(students).where(eq(students.schoolId, school.id));
      const admissionNo = `${school.admissionPrefix}-${String(Number(count[0]?.count ?? 0) + 1).padStart(4, "0")}`;
      await db.insert(students).values({ schoolId: school.id, admissionNo, firstName: input.firstName, middleName: input.middleName, lastName: input.lastName, gender: input.gender, dateOfBirth: input.dateOfBirth ? toDate(input.dateOfBirth) : undefined, phone: input.phone, email: input.email, currentClassId: input.classId, enrolledOn: toDate(input.enrolledOn) });
      const [student] = await db.select().from(students).where(eq(students.admissionNo, admissionNo)).limit(1);
      if (!student) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      if (input.guardian) {
        await db.insert(guardians).values({ schoolId: school.id, ...input.guardian });
        const [guardian] = await db.select().from(guardians).where(and(eq(guardians.schoolId, school.id), eq(guardians.phone, input.guardian.phone))).orderBy(desc(guardians.id)).limit(1);
        if (guardian) await db.insert(studentGuardians).values({ studentId: student.id, guardianId: guardian.id, isPrimary: true });
      }
      if (input.subjectIds?.length) await db.insert(studentSubjects).values(input.subjectIds.map(subjectId => ({ studentId: student.id, subjectId })));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "student.created", entityType: "student", entityId: student.id, metadata: { admissionNo } });
      return student;
    }),
    get: protectedProcedure.input(z.object({ studentId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      await assertStudentVisibility(ctx.user.id, ctx.user.role, input.studentId);
      const { db, school } = await getOperatingSchool();
      const [student] = await db.select({ id: students.id, schoolId: students.schoolId, admissionNo: students.admissionNo, firstName: students.firstName, middleName: students.middleName, lastName: students.lastName, gender: students.gender, dateOfBirth: students.dateOfBirth, phone: students.phone, email: students.email, status: students.status, enrolledOn: students.enrolledOn, form: schoolClasses.form, stream: schoolClasses.stream, classId: schoolClasses.id }).from(students).leftJoin(schoolClasses, eq(students.currentClassId, schoolClasses.id)).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id))).limit(1);
      if (!student || student.schoolId !== school.id) throw new TRPCError({ code: "NOT_FOUND", message: "Student not found." });
      const [guardianRows, documentRows, subjectRows, attendanceRows, feeRows, markRows] = await Promise.all([
        db.select({ id: guardians.id, firstName: guardians.firstName, lastName: guardians.lastName, relationship: guardians.relationship, phone: guardians.phone, email: guardians.email, isPrimary: studentGuardians.isPrimary }).from(studentGuardians).innerJoin(guardians, eq(studentGuardians.guardianId, guardians.id)).where(eq(studentGuardians.studentId, input.studentId)),
        db.select().from(studentDocuments).where(eq(studentDocuments.studentId, input.studentId)).orderBy(desc(studentDocuments.createdAt)),
        db.select({ id: subjects.id, code: subjects.code, name: subjects.name }).from(studentSubjects).innerJoin(subjects, eq(studentSubjects.subjectId, subjects.id)).where(eq(studentSubjects.studentId, input.studentId)),
        db.select({ status: attendanceRecords.status, attendanceDate: attendanceRecords.attendanceDate, absenceReason: attendanceRecords.absenceReason }).from(attendanceRecords).where(eq(attendanceRecords.studentId, input.studentId)).orderBy(desc(attendanceRecords.attendanceDate)).limit(31),
        db.select({ id: studentFeeAccounts.id, amountDue: studentFeeAccounts.amountDue, amountPaid: studentFeeAccounts.amountPaid, status: studentFeeAccounts.status, name: feeStructures.name, termId: feeStructures.termId }).from(studentFeeAccounts).innerJoin(feeStructures, eq(studentFeeAccounts.feeStructureId, feeStructures.id)).where(eq(studentFeeAccounts.studentId, input.studentId)),
        db.select({ score: marks.score, grade: marks.grade, gradePoints: marks.gradePoints, subject: subjects.name, assessment: assessments.title, assessmentDate: assessments.assessmentDate }).from(marks).innerJoin(subjects, eq(marks.subjectId, subjects.id)).innerJoin(assessments, eq(marks.assessmentId, assessments.id)).where(eq(marks.studentId, input.studentId)).orderBy(desc(marks.enteredAt)).limit(50),
      ]);
      return { student, guardians: guardianRows, documents: documentRows, subjects: subjectRows, attendance: attendanceRows, feeAccounts: feeRows, marks: markRows };
    }),
    results: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, ["parent", "student"]);
      const { db, school } = await getOperatingSchool();
      const studentIds = await getLinkedStudentIds(ctx.user.id, ctx.user.role);
      if (studentIds.length === 0) return [];
      return db.select({ studentId: students.id, admissionNo: students.admissionNo, firstName: students.firstName, lastName: students.lastName, subject: subjects.name, subjectCode: subjects.code, assessment: assessments.title, assessmentDate: assessments.assessmentDate, score: marks.score, grade: marks.grade, gradePoints: marks.gradePoints }).from(marks).innerJoin(students, eq(marks.studentId, students.id)).innerJoin(subjects, eq(marks.subjectId, subjects.id)).innerJoin(assessments, eq(marks.assessmentId, assessments.id)).where(and(eq(students.schoolId, school.id), inArray(marks.studentId, studentIds))).orderBy(desc(assessments.assessmentDate), asc(subjects.name)).limit(100);
    }),
    updateStudentEmail: protectedProcedure.input(z.object({ studentId: z.number().int().positive(), email: z.string().trim().email("Enter a valid learner email address.").max(320).optional() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      const [student] = await db.select({ id: students.id, email: students.email }).from(students).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id))).limit(1);
      if (!student) throw new TRPCError({ code: "NOT_FOUND", message: "Student not found in your school." });
      const normalizedEmail = input.email?.trim().toLowerCase() || null;
      if (normalizedEmail) {
        const existing = await db.select({ id: students.id, email: students.email }).from(students).where(and(eq(students.schoolId, school.id), isNotNull(students.email))).limit(500);
        if (existing.some(row => row.id !== student.id && row.email?.trim().toLowerCase() === normalizedEmail)) throw new TRPCError({ code: "CONFLICT", message: "That email is already linked to another learner in this school." });
      }
      await db.update(students).set({ email: normalizedEmail }).where(and(eq(students.id, student.id), eq(students.schoolId, school.id)));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "student.email_updated", entityType: "student", entityId: student.id, metadata: { previousEmail: student.email ?? null, email: normalizedEmail, cleared: normalizedEmail === null } });
      return { success: true, email: normalizedEmail };
    }),
    bulkUpdateEmails: protectedProcedure.input(z.object({ rows: z.array(z.object({ admissionNo: z.string().trim().min(2).max(40), email: z.string().trim().email("Enter a valid learner email address.").max(320) })).min(1).max(500) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      const normalizedRows = input.rows.map((row, index) => ({ row: index + 2, admissionNo: row.admissionNo.trim().toUpperCase(), email: row.email.trim().toLowerCase() }));
      const admissionNos = Array.from(new Set(normalizedRows.map(row => row.admissionNo)));
      const studentRows = await db.select({ id: students.id, admissionNo: students.admissionNo, email: students.email }).from(students).where(and(eq(students.schoolId, school.id), inArray(students.admissionNo, admissionNos)));
      const byAdmission = new Map(studentRows.map(row => [row.admissionNo.toUpperCase(), row]));
      const emailOwners = new Map<string, number>();
      const allLinked = await db.select({ id: students.id, email: students.email }).from(students).where(and(eq(students.schoolId, school.id), isNotNull(students.email))).limit(1000);
      allLinked.forEach(row => { if (row.email) emailOwners.set(row.email.trim().toLowerCase(), row.id); });
      const seenAdmissions = new Set<string>();
      const seenEmails = new Set<string>();
      const errors: Array<{ row: number; message: string }> = [];
      const validRows: Array<{ studentId: number; admissionNo: string; email: string }> = [];
      for (const item of normalizedRows) {
        const student = byAdmission.get(item.admissionNo);
        if (seenAdmissions.has(item.admissionNo)) { errors.push({ row: item.row, message: "duplicate admission number in import" }); continue; }
        seenAdmissions.add(item.admissionNo);
        if (!student) { errors.push({ row: item.row, message: "admission number was not found in this school" }); continue; }
        if (seenEmails.has(item.email)) { errors.push({ row: item.row, message: "duplicate email in import" }); continue; }
        seenEmails.add(item.email);
        const owner = emailOwners.get(item.email);
        if (owner && owner !== student.id) { errors.push({ row: item.row, message: "email is already linked to another learner in this school" }); continue; }
        validRows.push({ studentId: student.id, admissionNo: student.admissionNo, email: item.email });
      }
      for (const item of validRows) await db.update(students).set({ email: item.email }).where(and(eq(students.id, item.studentId), eq(students.schoolId, school.id)));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "student.emails_bulk_updated", entityType: "student_email_import", metadata: { updated: validRows.length, rejected: errors.length, admissions: validRows.map(item => item.admissionNo), errorRows: errors.map(error => error.row) } });
      return { updated: validRows.length, errors };
    }),
    linkStudentAccount: protectedProcedure.input(z.object({ studentId: z.number().int().positive(), userId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal"]);
      const { db, school } = await getOperatingSchool();
      const [student] = await db.select({ id: students.id }).from(students).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id))).limit(1);
      const account = await assertAndBindUserToSchool(db, input.userId, school.id);
      if (!student || !account) throw new TRPCError({ code: "NOT_FOUND", message: "Student or user account not found." });
      if (account.role !== "student") throw new TRPCError({ code: "BAD_REQUEST", message: "Assign the Student role before linking this account." });
      await db.update(students).set({ userId: input.userId }).where(eq(students.id, input.studentId));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "student.account_linked", entityType: "student", entityId: input.studentId, metadata: { userId: input.userId } });
      return { success: true };
    }),
    linkGuardianAccount: protectedProcedure.input(z.object({ guardianId: z.number().int().positive(), userId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal"]);
      const { db, school } = await getOperatingSchool();
      const [guardian] = await db.select({ id: guardians.id }).from(guardians).where(and(eq(guardians.id, input.guardianId), eq(guardians.schoolId, school.id))).limit(1);
      const account = await assertAndBindUserToSchool(db, input.userId, school.id);
      if (!guardian || !account) throw new TRPCError({ code: "NOT_FOUND", message: "Guardian or user account not found." });
      if (account.role !== "parent") throw new TRPCError({ code: "BAD_REQUEST", message: "Assign the Parent role before linking this account." });
      await db.update(guardians).set({ userId: input.userId }).where(eq(guardians.id, input.guardianId));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "guardian.account_linked", entityType: "guardian", entityId: input.guardianId, metadata: { userId: input.userId } });
      return { success: true };
    }),
    updateStatus: protectedProcedure.input(z.object({ studentId: z.number().int().positive(), status: z.enum(["active", "transferred", "completed", "inactive"]) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      await db.update(students).set({ status: input.status }).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id)));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "student.status_updated", entityType: "student", entityId: input.studentId, metadata: { status: input.status } });
      return { success: true };
    }),
    setSubjects: protectedProcedure.input(z.object({ studentId: z.number().int().positive(), subjectIds: z.array(z.number().int().positive()).max(20) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      const [student] = await db.select({ id: students.id }).from(students).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id))).limit(1);
      if (!student) throw new TRPCError({ code: "NOT_FOUND", message: "Student not found." });
      if (input.subjectIds.length) {
        const permitted = await db.select({ id: subjects.id }).from(subjects).where(and(eq(subjects.schoolId, school.id), inArray(subjects.id, input.subjectIds)));
        if (permitted.length !== input.subjectIds.length) throw new TRPCError({ code: "BAD_REQUEST", message: "One or more subjects do not belong to this school." });
      }
      await db.delete(studentSubjects).where(eq(studentSubjects.studentId, input.studentId));
      if (input.subjectIds.length) await db.insert(studentSubjects).values(input.subjectIds.map(subjectId => ({ studentId: input.studentId, subjectId })));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "student.subjects_updated", entityType: "student", entityId: input.studentId, metadata: { subjectIds: input.subjectIds } });
      return { success: true };
    }),
    uploadDocument: protectedProcedure.input(z.object({ studentId: z.number().int().positive(), fileName: z.string().min(1).max(255), mimeType: z.enum(["application/pdf", "image/jpeg", "image/png"]), documentType: z.string().min(2).max(50), base64: z.string().min(4) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      const [student] = await db.select({ id: students.id, admissionNo: students.admissionNo }).from(students).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id))).limit(1);
      if (!student) throw new TRPCError({ code: "NOT_FOUND", message: "Student not found." });
      const cleaned = input.base64.replace(/^data:[^;]+;base64,/, "");
      const bytes = Buffer.from(cleaned, "base64");
      if (bytes.length === 0 || bytes.length > 5 * 1024 * 1024) throw new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: "Documents must be between 1 byte and 5 MB." });
      const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const { key, url } = await storagePut(`schools/${school.id}/students/${student.admissionNo}/${safeName}`, bytes, input.mimeType);
      await db.insert(studentDocuments).values({ studentId: student.id, uploadedByUserId: ctx.user.id, storageKey: key, url, fileName: input.fileName, mimeType: input.mimeType, sizeBytes: bytes.length, documentType: input.documentType });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "student.document_uploaded", entityType: "studentDocument", entityId: student.id, metadata: { documentType: input.documentType, storageKey: key } });
      return { key, url };
    }),
  }),

  teachers: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      return db.select({ id: teachers.id, employeeNo: teachers.employeeNo, firstName: teachers.firstName, lastName: teachers.lastName, phone: teachers.phone, email: teachers.email, status: teachers.employmentStatus, disabledAt: teachers.disabledAt, disabledReason: teachers.disabledReason, department: departments.name }).from(teachers).leftJoin(departments, eq(teachers.departmentId, departments.id)).where(eq(teachers.schoolId, school.id)).orderBy(asc(teachers.lastName));
    }),
    create: protectedProcedure.input(z.object({ employeeNo: z.string().min(2).max(40), firstName: z.string().min(1).max(80), lastName: z.string().min(1).max(80), phone: z.string().max(20).optional(), email: z.string().email().optional(), departmentId: z.number().int().positive().optional(), userId: z.number().int().positive().optional() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      if (input.userId) await assertAndBindUserToSchool(db, input.userId, school.id);
      await db.insert(teachers).values({ schoolId: school.id, ...input });
      const [teacher] = await db.select().from(teachers).where(and(eq(teachers.schoolId, school.id), eq(teachers.employeeNo, input.employeeNo))).limit(1);
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "teacher.created", entityType: "teacher", entityId: teacher?.id });
      return teacher;
    }),
    workload: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal", "teacher", "class_teacher"]);
      const { db, school } = await getOperatingSchool();
      const teacher = await getTeacherForUser(ctx.user.id);
      const condition = teacher && !administrativeRoles.includes(ctx.user.role as (typeof administrativeRoles)[number]) ? eq(teacherAssignments.teacherId, teacher.id) : eq(teacherAssignments.schoolId, school.id);
      return db.select({ teacherId: teacherAssignments.teacherId, classId: teacherAssignments.classId, subject: subjects.name, form: schoolClasses.form, stream: schoolClasses.stream, firstName: teachers.firstName, lastName: teachers.lastName }).from(teacherAssignments).innerJoin(subjects, eq(teacherAssignments.subjectId, subjects.id)).innerJoin(schoolClasses, eq(teacherAssignments.classId, schoolClasses.id)).innerJoin(teachers, eq(teacherAssignments.teacherId, teachers.id)).where(condition).orderBy(asc(teachers.lastName));
    }),
    recordAttendance: protectedProcedure.input(z.object({ teacherId: z.number().int().positive(), attendanceDate: dateSchema, status: z.enum(["present", "absent", "late", "on_leave"]), notes: z.string().max(500).optional() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      const [teacher] = await db.select({ id: teachers.id }).from(teachers).where(and(eq(teachers.id, input.teacherId), eq(teachers.schoolId, school.id))).limit(1);
      if (!teacher) throw new TRPCError({ code: "NOT_FOUND", message: "Teacher not found." });
      const [existing] = await db.select({ id: teacherAttendance.id }).from(teacherAttendance).where(and(eq(teacherAttendance.teacherId, input.teacherId), eq(teacherAttendance.attendanceDate, toDate(input.attendanceDate)))).limit(1);
      if (existing) await db.update(teacherAttendance).set({ status: input.status, notes: input.notes, recordedByUserId: ctx.user.id }).where(eq(teacherAttendance.id, existing.id));
      else await db.insert(teacherAttendance).values({ teacherId: input.teacherId, attendanceDate: toDate(input.attendanceDate), status: input.status, notes: input.notes, recordedByUserId: ctx.user.id });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "teacher.attendance_recorded", entityType: "teacherAttendance", entityId: input.teacherId, metadata: { attendanceDate: input.attendanceDate, status: input.status } });
      return { success: true };
    }),
    setDepartment: protectedProcedure.input(z.object({ teacherId: z.number().int().positive(), departmentId: z.number().int().positive().nullable() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      const [teacher] = await db.select({ id: teachers.id }).from(teachers).where(and(eq(teachers.id, input.teacherId), eq(teachers.schoolId, school.id))).limit(1);
      if (!teacher) throw new TRPCError({ code: "NOT_FOUND", message: "Teacher not found." });
      if (input.departmentId) {
        const [department] = await db.select({ id: departments.id }).from(departments).where(and(eq(departments.id, input.departmentId), eq(departments.schoolId, school.id))).limit(1);
        if (!department) throw new TRPCError({ code: "BAD_REQUEST", message: "Department does not belong to this school." });
      }
      await db.update(teachers).set({ departmentId: input.departmentId }).where(eq(teachers.id, input.teacherId));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "teacher.department_updated", entityType: "teacher", entityId: input.teacherId, metadata: { departmentId: input.departmentId } });
      return { success: true };
    }),
    update: protectedProcedure.input(z.object({ teacherId: z.number().int().positive(), employeeNo: z.string().min(2).max(40), firstName: z.string().min(1).max(80), lastName: z.string().min(1).max(80), phone: z.string().max(20).nullable().optional(), email: z.string().email().nullable().optional(), employmentStatus: z.enum(["active", "on_leave", "inactive"]) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      validateNamedRecordUpdate("teacher", { employeeNo: input.employeeNo, firstName: input.firstName, lastName: input.lastName });
      const { db, school } = await getOperatingSchool();
      const [teacher] = await db.select({ id: teachers.id }).from(teachers).where(and(eq(teachers.id, input.teacherId), eq(teachers.schoolId, school.id))).limit(1);
      if (!teacher) throw new TRPCError({ code: "NOT_FOUND", message: "Teacher not found." });
      await db.update(teachers).set({ employeeNo: input.employeeNo, firstName: input.firstName, lastName: input.lastName, phone: input.phone, email: input.email, employmentStatus: input.employmentStatus }).where(eq(teachers.id, input.teacherId));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "teacher.updated", entityType: "teacher", entityId: input.teacherId, metadata: { employeeNo: input.employeeNo, employmentStatus: input.employmentStatus } });
      return { success: true };
    }),
    remove: protectedProcedure.input(z.object({ teacherId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal"]);
      const { db, school } = await getOperatingSchool();
      const [teacher] = await db.select({ id: teachers.id, firstName: teachers.firstName, lastName: teachers.lastName }).from(teachers).where(and(eq(teachers.id, input.teacherId), eq(teachers.schoolId, school.id))).limit(1);
      if (!teacher) throw new TRPCError({ code: "NOT_FOUND", message: "Teacher not found." });
      const [classLinks, allocationLinks, timetableLinks, attendanceLinks, markLinks, assignmentLinks] = await Promise.all([
        db.select({ id: schoolClasses.id }).from(schoolClasses).where(eq(schoolClasses.classTeacherId, input.teacherId)).limit(1),
        db.select({ id: teacherAssignments.id }).from(teacherAssignments).where(eq(teacherAssignments.teacherId, input.teacherId)).limit(1),
        db.select({ id: timetableSlots.id }).from(timetableSlots).where(eq(timetableSlots.teacherId, input.teacherId)).limit(1),
        db.select({ id: teacherAttendance.id }).from(teacherAttendance).where(eq(teacherAttendance.teacherId, input.teacherId)).limit(1),
        db.select({ id: marks.id }).from(marks).where(eq(marks.teacherId, input.teacherId)).limit(1),
        db.select({ id: assignments.id }).from(assignments).where(eq(assignments.teacherId, input.teacherId)).limit(1),
      ]);
      try {
        assertRecordRemovable("teacher", { classes: Boolean(classLinks.length), allocations: Boolean(allocationLinks.length), timetable: Boolean(timetableLinks.length), attendance: Boolean(attendanceLinks.length), marks: Boolean(markLinks.length), assignments: Boolean(assignmentLinks.length) });
      } catch (error) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: error instanceof Error ? error.message : "Teacher has linked operational data." });
      }
      await db.delete(teachers).where(eq(teachers.id, input.teacherId));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "teacher.removed", entityType: "teacher", entityId: input.teacherId, metadata: { name: `${teacher.firstName} ${teacher.lastName}` } });
      return { success: true };
    }),
  }),

  academics: router({
    config: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      const [years, classRows, subjectRows, departmentRows] = await Promise.all([
        db.select().from(academicYears).where(eq(academicYears.schoolId, school.id)).orderBy(desc(academicYears.startsOn)),
        db.select().from(schoolClasses).where(eq(schoolClasses.schoolId, school.id)).orderBy(asc(schoolClasses.form), asc(schoolClasses.stream)),
        db.select().from(subjects).where(eq(subjects.schoolId, school.id)).orderBy(asc(subjects.name)),
        db.select().from(departments).where(eq(departments.schoolId, school.id)).orderBy(asc(departments.name)),
      ]);
      const termRows = years.length ? await db.select().from(terms).where(inArray(terms.academicYearId, years.map(year => year.id))).orderBy(asc(terms.startsOn)) : [];
      return { school: { ...school, logoUrl: school.logoKey ? `/manus-storage/${school.logoKey}` : null }, academicYears: years, terms: termRows, classes: classRows, subjects: subjectRows, departments: departmentRows };
    }),
    createAcademicYear: protectedProcedure.input(z.object({ name: z.string().regex(/^20\d{2}$/), startsOn: dateSchema, endsOn: dateSchema, isActive: z.boolean().default(false) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      if (input.endsOn <= input.startsOn) throw new TRPCError({ code: "BAD_REQUEST", message: "Academic year end date must be after its start date." });
      const { db, school } = await getOperatingSchool();
      if (input.isActive) await db.update(academicYears).set({ isActive: false }).where(eq(academicYears.schoolId, school.id));
      await db.insert(academicYears).values({ schoolId: school.id, name: input.name, startsOn: toDate(input.startsOn), endsOn: toDate(input.endsOn), isActive: input.isActive });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "academic_year.created", entityType: "academicYear", metadata: { name: input.name } });
      return { success: true };
    }),
    createTerm: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive(), name: z.enum(["Term 1", "Term 2", "Term 3"]), startsOn: dateSchema, endsOn: dateSchema, isActive: z.boolean().default(false) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      if (input.endsOn <= input.startsOn) throw new TRPCError({ code: "BAD_REQUEST", message: "Term end date must be after its start date." });
      const { db, school } = await getOperatingSchool();
      const [year] = await db.select({ id: academicYears.id }).from(academicYears).where(and(eq(academicYears.id, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1);
      if (!year) throw new TRPCError({ code: "NOT_FOUND", message: "Academic year not found." });
      if (input.isActive) await db.update(terms).set({ isActive: false }).where(eq(terms.academicYearId, input.academicYearId));
      await db.insert(terms).values({ academicYearId: input.academicYearId, name: input.name, startsOn: toDate(input.startsOn), endsOn: toDate(input.endsOn), isActive: input.isActive });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "term.created", entityType: "term", metadata: { academicYearId: input.academicYearId, name: input.name } });
      return { success: true };
    }),
    createDepartment: protectedProcedure.input(z.object({ name: z.string().min(2).max(100), code: z.string().min(2).max(20).transform(value => value.toUpperCase()) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      await db.insert(departments).values({ schoolId: school.id, ...input });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "department.created", entityType: "department", metadata: input });
      return { success: true };
    }),
    createClass: protectedProcedure.input(z.object({ form: z.enum(["Form 1", "Form 2", "Form 3", "Form 4"]), stream: z.string().min(1).max(40), capacity: z.number().int().min(1).max(120).default(45) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      await db.insert(schoolClasses).values({ schoolId: school.id, ...input });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "class.created", entityType: "class", metadata: input });
      return { success: true };
    }),
    updateClass: protectedProcedure.input(z.object({ classId: z.number().int().positive(), capacity: z.number().int().min(1).max(120), classTeacherId: z.number().int().positive().nullable() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      validateClassCapacity(input.capacity);
      const { db, school } = await getOperatingSchool();
      const [schoolClass] = await db.select({ id: schoolClasses.id }).from(schoolClasses).where(and(eq(schoolClasses.id, input.classId), eq(schoolClasses.schoolId, school.id))).limit(1);
      if (!schoolClass) throw new TRPCError({ code: "NOT_FOUND", message: "Class not found." });
      if (input.classTeacherId) {
        const [teacher] = await db.select({ id: teachers.id }).from(teachers).where(and(eq(teachers.id, input.classTeacherId), eq(teachers.schoolId, school.id), eq(teachers.employmentStatus, "active"))).limit(1);
        try { assertEligibleClassTeacher(Boolean(teacher)); } catch (error) { throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "Invalid class teacher." }); }
      }
      await db.update(schoolClasses).set({ capacity: input.capacity, classTeacherId: input.classTeacherId }).where(eq(schoolClasses.id, input.classId));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "class.updated", entityType: "class", entityId: input.classId, metadata: { capacity: input.capacity, classTeacherId: input.classTeacherId } });
      return { success: true };
    }),
    createSubject: protectedProcedure.input(z.object({ code: z.string().min(2).max(20).transform(value => value.toUpperCase()), name: z.string().min(2).max(100), category: z.enum(["compulsory", "optional"]).default("compulsory") })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      await db.insert(subjects).values({ schoolId: school.id, ...input });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "subject.created", entityType: "subject", metadata: input });
      return { success: true };
    }),
    updateSubject: protectedProcedure.input(z.object({ subjectId: z.number().int().positive(), code: z.string().min(2).max(20).transform(value => value.toUpperCase()), name: z.string().min(2).max(100), category: z.enum(["compulsory", "optional"]), isActive: z.boolean() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      validateNamedRecordUpdate("subject", { code: input.code, name: input.name });
      const { db, school } = await getOperatingSchool();
      const [subject] = await db.select({ id: subjects.id }).from(subjects).where(and(eq(subjects.id, input.subjectId), eq(subjects.schoolId, school.id))).limit(1);
      if (!subject) throw new TRPCError({ code: "NOT_FOUND", message: "Subject not found." });
      await db.update(subjects).set({ code: input.code, name: input.name, category: input.category, isActive: input.isActive }).where(eq(subjects.id, input.subjectId));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "subject.updated", entityType: "subject", entityId: input.subjectId, metadata: { code: input.code, name: input.name, category: input.category, isActive: input.isActive } });
      return { success: true };
    }),
    removeSubject: protectedProcedure.input(z.object({ subjectId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal"]);
      const { db, school } = await getOperatingSchool();
      const [subject] = await db.select({ id: subjects.id, name: subjects.name }).from(subjects).where(and(eq(subjects.id, input.subjectId), eq(subjects.schoolId, school.id))).limit(1);
      if (!subject) throw new TRPCError({ code: "NOT_FOUND", message: "Subject not found." });
      const [studentLinks, teacherLinks, markLinks, timetableLinks, assignmentLinks] = await Promise.all([
        db.select({ id: studentSubjects.id }).from(studentSubjects).where(eq(studentSubjects.subjectId, input.subjectId)).limit(1),
        db.select({ id: teacherAssignments.id }).from(teacherAssignments).where(eq(teacherAssignments.subjectId, input.subjectId)).limit(1),
        db.select({ id: marks.id }).from(marks).where(eq(marks.subjectId, input.subjectId)).limit(1),
        db.select({ id: timetableSlots.id }).from(timetableSlots).where(eq(timetableSlots.subjectId, input.subjectId)).limit(1),
        db.select({ id: assignments.id }).from(assignments).where(eq(assignments.subjectId, input.subjectId)).limit(1),
      ]);
      try {
        assertRecordRemovable("subject", { learnerAllocations: Boolean(studentLinks.length), teacherAssignments: Boolean(teacherLinks.length), marks: Boolean(markLinks.length), timetables: Boolean(timetableLinks.length), assignments: Boolean(assignmentLinks.length) });
      } catch (error) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: error instanceof Error ? error.message : "Subject has linked operational data." });
      }
      await db.delete(subjects).where(eq(subjects.id, input.subjectId));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "subject.removed", entityType: "subject", entityId: input.subjectId, metadata: { name: subject.name } });
      return { success: true };
    }),
    assignTeacher: protectedProcedure.input(z.object({ teacherId: z.number().int().positive(), subjectId: z.number().int().positive(), classId: z.number().int().positive(), academicYearId: z.number().int().positive(), termId: z.number().int().positive().optional() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      await db.insert(teacherAssignments).values({ schoolId: school.id, ...input });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "teacher.assignment_created", entityType: "teacherAssignment", metadata: input });
      return { success: true };
    }),
    createAssessment: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive().optional(), targetForm: z.enum(["Form 1", "Form 2", "Form 3", "Form 4"]).optional(), title: z.string().trim().min(2).max(140), assessmentType: z.enum(["exam", "test", "assignment"]), maxMarks: z.number().positive().max(1000).default(100), assessmentDate: dateSchema }).refine(input => Boolean(input.classId) !== Boolean(input.targetForm), { message: "Choose one class or one form audience." })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      if (input.targetForm && !administrativeRoles.includes(ctx.user.role as (typeof administrativeRoles)[number])) throw new TRPCError({ code: "FORBIDDEN", message: "Only school leadership can schedule an assessment for an entire form." });
      const classRows = input.targetForm
        ? await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(and(eq(schoolClasses.schoolId, school.id), eq(schoolClasses.form, input.targetForm)))
        : await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(and(eq(schoolClasses.schoolId, school.id), eq(schoolClasses.id, input.classId!))).limit(1);
      if (!classRows.length) throw new TRPCError({ code: "NOT_FOUND", message: "No matching class groups were found in your school." });
      if (!input.targetForm) await assertTeacherAssignment(ctx.user.id, ctx.user.role, classRows[0].id);
      await Promise.all(classRows.map(classRow => db.insert(assessments).values({ schoolId: school.id, academicYearId: input.academicYearId, termId: input.termId, classId: classRow.id, title: input.title, assessmentType: input.assessmentType, maxMarks: String(input.maxMarks), assessmentDate: toDate(input.assessmentDate), createdByUserId: ctx.user.id })));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "assessment.created", entityType: "assessment", metadata: { classIds: classRows.map(row => row.id), targetForm: input.targetForm ?? null, title: input.title, assessmentDate: input.assessmentDate } });
      return { success: true, count: classRows.length, targetForm: input.targetForm ?? null };
    }),
    assessmentList: protectedProcedure.input(z.object({ classId: z.number().int().positive().optional() }).optional()).query(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      if (input?.classId) await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const filter = input?.classId ? and(eq(assessments.schoolId, school.id), eq(assessments.classId, input.classId)) : eq(assessments.schoolId, school.id);
      return db.select({ id: assessments.id, title: assessments.title, type: assessments.assessmentType, classId: assessments.classId, maxMarks: assessments.maxMarks, assessmentDate: assessments.assessmentDate, form: schoolClasses.form, stream: schoolClasses.stream }).from(assessments).innerJoin(schoolClasses, eq(assessments.classId, schoolClasses.id)).where(filter).orderBy(desc(assessments.assessmentDate)).limit(100);
    }),
    enterMark: protectedProcedure.input(z.object({ assessmentId: z.number().int().positive(), studentId: z.number().int().positive(), subjectId: z.number().int().positive(), score: z.number().min(0).max(1000), comment: z.string().max(500).optional() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      const [assessment] = await db.select().from(assessments).where(and(eq(assessments.id, input.assessmentId), eq(assessments.schoolId, school.id))).limit(1);
      if (!assessment) throw new TRPCError({ code: "NOT_FOUND", message: "Assessment not found." });
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, assessment.classId, input.subjectId);
      const [student] = await db.select({ id: students.id }).from(students).where(and(eq(students.id, input.studentId), eq(students.currentClassId, assessment.classId))).limit(1);
      if (!student) throw new TRPCError({ code: "BAD_REQUEST", message: "The student is not assigned to the assessment class." });
      if (input.score > Number(assessment.maxMarks)) throw new TRPCError({ code: "BAD_REQUEST", message: "Score cannot exceed maximum marks." });
      const [teacher] = await db.select().from(teachers).where(eq(teachers.userId, ctx.user.id)).limit(1);
      const [assignedTeacher] = await db.select({ teacherId: teacherAssignments.teacherId }).from(teacherAssignments).where(and(eq(teacherAssignments.classId, assessment.classId), eq(teacherAssignments.subjectId, input.subjectId))).limit(1);
      if (!teacher && !assignedTeacher) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Assign a teacher to this class and subject before entering marks." });
      const grade = calculateGrade(input.score, Number(assessment.maxMarks), school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE);
      const values = { assessmentId: input.assessmentId, studentId: input.studentId, subjectId: input.subjectId, teacherId: teacher?.id ?? assignedTeacher.teacherId, score: String(input.score), grade: grade.grade, gradePoints: grade.points, comment: input.comment };
      const [existing] = await db.select({ id: marks.id }).from(marks).where(and(eq(marks.assessmentId, input.assessmentId), eq(marks.studentId, input.studentId), eq(marks.subjectId, input.subjectId))).limit(1);
      if (existing) await db.update(marks).set({ score: values.score, grade: values.grade, gradePoints: values.gradePoints, comment: values.comment, teacherId: values.teacherId }).where(eq(marks.id, existing.id));
      else await db.insert(marks).values(values);
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: existing ? "mark.updated" : "mark.entered", entityType: "mark", entityId: existing?.id, metadata: { assessmentId: input.assessmentId, studentId: input.studentId, subjectId: input.subjectId, grade: grade.grade } });
      return grade;
    }),
    results: protectedProcedure.input(z.object({ studentId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      await assertStudentVisibility(ctx.user.id, ctx.user.role, input.studentId);
      const { db } = await getOperatingSchool();
      const resultRows = await db.select({ score: marks.score, grade: marks.grade, gradePoints: marks.gradePoints, subject: subjects.name, assessment: assessments.title, maxMarks: assessments.maxMarks, date: assessments.assessmentDate }).from(marks).innerJoin(subjects, eq(marks.subjectId, subjects.id)).innerJoin(assessments, eq(marks.assessmentId, assessments.id)).where(eq(marks.studentId, input.studentId)).orderBy(desc(assessments.assessmentDate));
      return { rows: resultRows, summary: summarizeMarks(resultRows.map(row => ({ score: Number(row.score), maxMarks: Number(row.maxMarks), points: row.gradePoints }))) };
    }),
    performance: protectedProcedure.input(z.object({ classId: z.number().int().positive(), subjectId: z.number().int().positive().optional() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId, input.subjectId);
      const { db } = await getOperatingSchool();
      const rows = await db.select({ subjectId: subjects.id, subject: subjects.name, score: marks.score, maxMarks: assessments.maxMarks, points: marks.gradePoints }).from(marks).innerJoin(assessments, eq(marks.assessmentId, assessments.id)).innerJoin(subjects, eq(marks.subjectId, subjects.id)).where(and(eq(assessments.classId, input.classId), ...(input.subjectId ? [eq(marks.subjectId, input.subjectId)] : [])));
      const grouped = new Map<number, { subject: string; entries: Array<{ score: number; maxMarks: number; points: number }> }>();
      for (const row of rows) {
        const entry = grouped.get(row.subjectId) ?? { subject: row.subject, entries: [] };
        entry.entries.push({ score: Number(row.score), maxMarks: Number(row.maxMarks), points: row.points });
        grouped.set(row.subjectId, entry);
      }
      return Array.from(grouped.entries()).map(([subjectId, value]) => ({ subjectId, subject: value.subject, learnersMarked: value.entries.length, ...summarizeMarks(value.entries) }));
    }),
    classPerformanceOverview: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive(), termId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      const [term] = await db.select({ id: terms.id }).from(terms).innerJoin(academicYears, eq(terms.academicYearId, academicYears.id)).where(and(eq(terms.id, input.termId), eq(terms.academicYearId, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1);
      if (!term) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a term that belongs to the selected academic year in this school." });
      const classRows = await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(eq(schoolClasses.schoolId, school.id)).orderBy(asc(schoolClasses.form), asc(schoolClasses.stream));
      const rows = await db.select({ classId: assessments.classId, subjectId: subjects.id, subject: subjects.name, score: marks.score, maxMarks: assessments.maxMarks, points: marks.gradePoints }).from(marks).innerJoin(assessments, eq(marks.assessmentId, assessments.id)).innerJoin(subjects, eq(marks.subjectId, subjects.id)).where(and(eq(assessments.schoolId, school.id), eq(assessments.academicYearId, input.academicYearId), eq(assessments.termId, input.termId)));
      const calculate = (entries: Array<{ score: string; maxMarks: string; points: number }>) => {
        const summary = summarizePerformanceEntries(entries);
        return { ...summary, meanGrade: summary.entries ? calculateGrade(summary.averagePercentage, 100, school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE).grade : null };
      };
      const classSummaries = classRows.map(classRow => ({ classId: classRow.id, form: classRow.form, stream: classRow.stream, ...calculate(rows.filter(row => row.classId === classRow.id)) }));
      const subjectsById = new Map<number, Array<{ score: string; maxMarks: string; points: number }>>();
      const subjectNames = new Map<number, string>();
      for (const row of rows) { subjectsById.set(row.subjectId, [...(subjectsById.get(row.subjectId) ?? []), row]); subjectNames.set(row.subjectId, row.subject); }
      const subjectRanking = Array.from(subjectsById.entries()).map(([subjectId, entries]) => ({ subjectId, subject: subjectNames.get(subjectId) ?? "Subject", ...calculate(entries) })).sort((left, right) => right.averagePercentage - left.averagePercentage || right.meanPoints - left.meanPoints || left.subject.localeCompare(right.subject)).map((row, index) => ({ ...row, rank: index + 1 }));
      return { classSummaries, subjectRanking, totalMarkEntries: rows.length };
    }),
    classPerformanceTrends: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      const yearRows = await db.select({ id: academicYears.id }).from(academicYears).where(and(eq(academicYears.id, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1);
      if (!yearRows.length) throw new TRPCError({ code: "BAD_REQUEST", message: "Select an academic year belonging to this school." });
      const classRows = await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(eq(schoolClasses.schoolId, school.id)).orderBy(asc(schoolClasses.form), asc(schoolClasses.stream));
      const termRows = await db.select({ id: terms.id, name: terms.name, startsOn: terms.startsOn }).from(terms).where(eq(terms.academicYearId, input.academicYearId)).orderBy(asc(terms.startsOn));
      const termIds = termRows.map(term => term.id);
      const classIds = classRows.map(schoolClass => schoolClass.id);
      const rows = termIds.length && classIds.length ? await db.select({ classId: assessments.classId, termId: assessments.termId, score: marks.score, maxMarks: assessments.maxMarks, points: marks.gradePoints }).from(marks).innerJoin(assessments, eq(marks.assessmentId, assessments.id)).where(and(eq(assessments.schoolId, school.id), eq(assessments.academicYearId, input.academicYearId), inArray(assessments.classId, classIds), inArray(assessments.termId, termIds))) : [];
      const classTrends = classRows.map(classRecord => ({ class: classRecord, points: buildTermPerformanceTrend(termRows, rows.filter(row => row.classId === classRecord.id).map(row => ({ termId: row.termId, score: row.score, maxMarks: row.maxMarks, points: row.points }))).map(point => ({ ...point, meanGrade: point.entries ? calculateGrade(point.averagePercentage, 100, school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE).grade : null })) }));
      return { academicYearId: input.academicYearId, classTrends };
    }),
  }),

  cbc: router({
    progressDashboard: protectedProcedure.input(z.object({ classId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const scope = and(eq(cbcRubrics.schoolId, school.id), eq(cbcRubrics.classId, input.classId), eq(students.schoolId, school.id));
      const [levelRows, learnerRows, strandRows] = await Promise.all([
        db.select({ level: cbcEvidence.performanceLevel, total: count() }).from(cbcEvidence)
          .innerJoin(cbcStrands, eq(cbcEvidence.strandId, cbcStrands.id))
          .innerJoin(cbcRubrics, eq(cbcStrands.rubricId, cbcRubrics.id))
          .innerJoin(students, eq(cbcEvidence.studentId, students.id))
          .where(scope).groupBy(cbcEvidence.performanceLevel),
        db.select({ total: sql<number>`count(distinct ${cbcEvidence.studentId})` }).from(cbcEvidence)
          .innerJoin(cbcStrands, eq(cbcEvidence.strandId, cbcStrands.id))
          .innerJoin(cbcRubrics, eq(cbcStrands.rubricId, cbcRubrics.id))
          .innerJoin(students, eq(cbcEvidence.studentId, students.id))
          .where(scope),
        db.select({ strandId: cbcStrands.id, strandName: cbcStrands.strandName, total: count(), meetingOrExceeding: sql<number>`count(*) filter (where ${cbcEvidence.performanceLevel} in ('meeting', 'exceeding'))` }).from(cbcEvidence)
          .innerJoin(cbcStrands, eq(cbcEvidence.strandId, cbcStrands.id))
          .innerJoin(cbcRubrics, eq(cbcStrands.rubricId, cbcRubrics.id))
          .innerJoin(students, eq(cbcEvidence.studentId, students.id))
          .where(scope).groupBy(cbcStrands.id, cbcStrands.strandName).orderBy(asc(cbcStrands.strandName)).limit(100),
      ]);
      const levels = { below: 0, approaching: 0, meeting: 0, exceeding: 0 };
      for (const row of levelRows) if (row.level in levels) levels[row.level as keyof typeof levels] = Number(row.total);
      return { totalEvidence: Object.values(levels).reduce((sum, value) => sum + value, 0), learnersAssessed: Number(learnerRows[0]?.total ?? 0), levels, strandSummaries: strandRows.map(row => ({ ...row, total: Number(row.total), meetingOrExceeding: Number(row.meetingOrExceeding) })) };
    }),
    myProgress: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, ["parent", "student"]);
      const { db, school } = await getOperatingSchool();
      const studentIds = await getLinkedStudentIds(ctx.user.id, ctx.user.role);
      if (!studentIds.length) return [];
      return db.select({ id: cbcEvidence.id, studentId: students.id, firstName: students.firstName, lastName: students.lastName, subjectName: subjects.name, rubricTitle: cbcRubrics.title, strandName: cbcStrands.strandName, subStrandName: cbcStrands.subStrandName, learningOutcome: cbcStrands.learningOutcome, performanceLevel: cbcEvidence.performanceLevel, evidence: cbcEvidence.evidence, assessmentDate: cbcEvidence.assessmentDate })
        .from(cbcEvidence).innerJoin(cbcStrands, eq(cbcEvidence.strandId, cbcStrands.id)).innerJoin(cbcRubrics, eq(cbcStrands.rubricId, cbcRubrics.id)).innerJoin(subjects, eq(cbcRubrics.subjectId, subjects.id)).innerJoin(students, eq(cbcEvidence.studentId, students.id))
        .where(and(eq(cbcRubrics.schoolId, school.id), eq(students.schoolId, school.id), inArray(students.id, studentIds)))
        .orderBy(desc(cbcEvidence.assessmentDate), asc(students.lastName), asc(students.firstName)).limit(300);
    }),
    workspace: protectedProcedure.input(z.object({ classId: z.number().int().positive().optional() }).optional()).query(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      if (input?.classId) await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const rubricFilter = input?.classId
        ? and(eq(cbcRubrics.schoolId, school.id), eq(cbcRubrics.classId, input.classId))
        : eq(cbcRubrics.schoolId, school.id);
      const rubrics = await db.select({
        id: cbcRubrics.id,
        classId: cbcRubrics.classId,
        subjectId: cbcRubrics.subjectId,
        academicYearId: cbcRubrics.academicYearId,
        termId: cbcRubrics.termId,
        title: cbcRubrics.title,
        belowDescriptor: cbcRubrics.belowDescriptor,
        approachingDescriptor: cbcRubrics.approachingDescriptor,
        meetingDescriptor: cbcRubrics.meetingDescriptor,
        exceedingDescriptor: cbcRubrics.exceedingDescriptor,
        classForm: schoolClasses.form,
        classStream: schoolClasses.stream,
        subjectName: subjects.name,
        subjectCode: subjects.code,
        academicYearName: academicYears.name,
        termName: terms.name,
      }).from(cbcRubrics)
        .innerJoin(schoolClasses, eq(cbcRubrics.classId, schoolClasses.id))
        .innerJoin(subjects, eq(cbcRubrics.subjectId, subjects.id))
        .innerJoin(academicYears, eq(cbcRubrics.academicYearId, academicYears.id))
        .innerJoin(terms, eq(cbcRubrics.termId, terms.id))
        .where(rubricFilter)
        .orderBy(desc(cbcRubrics.createdAt))
        .limit(200);
      const rubricIds = rubrics.map(rubric => rubric.id);
      const strands = rubricIds.length
        ? await db.select({ id: cbcStrands.id, rubricId: cbcStrands.rubricId, strandName: cbcStrands.strandName, subStrandName: cbcStrands.subStrandName, learningOutcome: cbcStrands.learningOutcome, createdAt: cbcStrands.createdAt })
          .from(cbcStrands).where(inArray(cbcStrands.rubricId, rubricIds)).orderBy(asc(cbcStrands.strandName)).limit(500)
        : [];
      const observations = rubricIds.length
        ? await db.select({
          id: cbcEvidence.id,
          strandId: cbcEvidence.strandId,
          rubricId: cbcStrands.rubricId,
          strandName: cbcStrands.strandName,
          rubricTitle: cbcRubrics.title,
          subjectName: subjects.name,
          studentId: students.id,
          firstName: students.firstName,
          lastName: students.lastName,
          admissionNo: students.admissionNo,
          performanceLevel: cbcEvidence.performanceLevel,
          evidence: cbcEvidence.evidence,
          assessmentDate: cbcEvidence.assessmentDate,
          updatedAt: cbcEvidence.updatedAt,
        }).from(cbcEvidence)
          .innerJoin(cbcStrands, eq(cbcEvidence.strandId, cbcStrands.id))
          .innerJoin(cbcRubrics, eq(cbcStrands.rubricId, cbcRubrics.id))
          .innerJoin(subjects, eq(cbcRubrics.subjectId, subjects.id))
          .innerJoin(students, eq(cbcEvidence.studentId, students.id))
          .where(and(eq(cbcRubrics.schoolId, school.id), inArray(cbcRubrics.id, rubricIds)))
          .orderBy(desc(cbcEvidence.assessmentDate), asc(students.lastName), asc(students.firstName))
          .limit(500)
        : [];
      return { rubrics, strands, observations };
    }),
    learners: protectedProcedure.input(z.object({ classId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      return db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo })
        .from(students)
        .where(and(eq(students.schoolId, school.id), eq(students.currentClassId, input.classId), eq(students.status, "active")))
        .orderBy(asc(students.lastName), asc(students.firstName))
        .limit(300);
    }),
    createRubric: protectedProcedure.input(z.object({
      classId: z.number().int().positive(),
      subjectId: z.number().int().positive(),
      academicYearId: z.number().int().positive(),
      termId: z.number().int().positive(),
      title: z.string().trim().min(2).max(160),
      belowDescriptor: z.string().trim().min(4).max(1500),
      approachingDescriptor: z.string().trim().min(4).max(1500),
      meetingDescriptor: z.string().trim().min(4).max(1500),
      exceedingDescriptor: z.string().trim().min(4).max(1500),
    })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      const [classRow, subjectRow, yearTerm] = await Promise.all([
        db.select({ id: schoolClasses.id }).from(schoolClasses).where(and(eq(schoolClasses.id, input.classId), eq(schoolClasses.schoolId, school.id))).limit(1),
        db.select({ id: subjects.id }).from(subjects).where(and(eq(subjects.id, input.subjectId), eq(subjects.schoolId, school.id), eq(subjects.isActive, true))).limit(1),
        db.select({ termId: terms.id }).from(terms).innerJoin(academicYears, eq(terms.academicYearId, academicYears.id)).where(and(eq(terms.id, input.termId), eq(academicYears.id, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1),
      ]);
      if (!classRow.length || !subjectRow.length || !yearTerm.length) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a class, active subject, academic year, and term that belong to this school." });
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId, input.subjectId);
      const [created] = await db.insert(cbcRubrics).values({ ...input, schoolId: school.id, createdByUserId: ctx.user.id }).returning({ id: cbcRubrics.id });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "cbc.rubric_created", entityType: "cbcRubric", entityId: created.id, metadata: { classId: input.classId, subjectId: input.subjectId, academicYearId: input.academicYearId, termId: input.termId, title: input.title } });
      return { success: true, id: created.id };
    }),
    updateRubric: protectedProcedure.input(z.object({
      rubricId: z.number().int().positive(),
      title: z.string().trim().min(2).max(160),
      belowDescriptor: z.string().trim().min(4).max(1500),
      approachingDescriptor: z.string().trim().min(4).max(1500),
      meetingDescriptor: z.string().trim().min(4).max(1500),
      exceedingDescriptor: z.string().trim().min(4).max(1500),
    })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      const [rubric] = await db.select({ id: cbcRubrics.id, classId: cbcRubrics.classId, subjectId: cbcRubrics.subjectId }).from(cbcRubrics).where(and(eq(cbcRubrics.id, input.rubricId), eq(cbcRubrics.schoolId, school.id))).limit(1);
      if (!rubric) throw new TRPCError({ code: "NOT_FOUND", message: "CBC rubric not found." });
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, rubric.classId, rubric.subjectId);
      const { rubricId, ...values } = input;
      await db.update(cbcRubrics).set(values).where(eq(cbcRubrics.id, rubric.id));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "cbc.rubric_updated", entityType: "cbcRubric", entityId: rubric.id, metadata: { title: input.title } });
      return { success: true };
    }),
    createStrand: protectedProcedure.input(z.object({ rubricId: z.number().int().positive(), strandName: z.string().trim().min(2).max(160), subStrandName: z.string().trim().max(160).optional(), learningOutcome: z.string().trim().min(4).max(4000) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      const [rubric] = await db.select({ id: cbcRubrics.id, classId: cbcRubrics.classId, subjectId: cbcRubrics.subjectId }).from(cbcRubrics).where(and(eq(cbcRubrics.id, input.rubricId), eq(cbcRubrics.schoolId, school.id))).limit(1);
      if (!rubric) throw new TRPCError({ code: "NOT_FOUND", message: "CBC rubric not found." });
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, rubric.classId, rubric.subjectId);
      const [strand] = await db.insert(cbcStrands).values({ ...input, subStrandName: input.subStrandName || null }).returning({ id: cbcStrands.id });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "cbc.strand_created", entityType: "cbcStrand", entityId: strand.id, metadata: { rubricId: input.rubricId, strandName: input.strandName, subStrandName: input.subStrandName ?? null } });
      return { success: true, id: strand.id };
    }),
    recordEvidence: protectedProcedure.input(z.object({
      strandId: z.number().int().positive(),
      studentId: z.number().int().positive(),
      performanceLevel: z.enum(["below", "approaching", "meeting", "exceeding"]),
      evidence: z.string().trim().min(4).max(4000),
      assessmentDate: dateSchema,
    })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      const [strand] = await db.select({ id: cbcStrands.id, classId: cbcRubrics.classId, subjectId: cbcRubrics.subjectId })
        .from(cbcStrands).innerJoin(cbcRubrics, eq(cbcStrands.rubricId, cbcRubrics.id))
        .where(and(eq(cbcStrands.id, input.strandId), eq(cbcRubrics.schoolId, school.id))).limit(1);
      if (!strand) throw new TRPCError({ code: "NOT_FOUND", message: "CBC strand not found." });
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, strand.classId, strand.subjectId);
      const [student] = await db.select({ id: students.id }).from(students).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id), eq(students.currentClassId, strand.classId), eq(students.status, "active"))).limit(1);
      if (!student) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an active learner from the rubric’s class." });
      const assessmentDate = toDate(input.assessmentDate);
      await db.insert(cbcEvidence).values({ ...input, assessmentDate, assessedByUserId: ctx.user.id, updatedAt: new Date() }).onConflictDoUpdate({
        target: [cbcEvidence.studentId, cbcEvidence.strandId, cbcEvidence.assessmentDate],
        set: { performanceLevel: input.performanceLevel, evidence: input.evidence, assessedByUserId: ctx.user.id, updatedAt: new Date() },
      });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "cbc.evidence_recorded", entityType: "cbcEvidence", metadata: { studentId: input.studentId, strandId: input.strandId, performanceLevel: input.performanceLevel, assessmentDate: input.assessmentDate } });
      return { success: true };
    }),
  }),

  reportCards: router({
    editableSheet: protectedProcedure.input(z.object({ studentId: z.number().int().positive(), academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const [student] = await db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo, currentClassId: students.currentClassId }).from(students).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id))).limit(1);
      if (!student) throw new TRPCError({ code: "NOT_FOUND", message: "Learner not found in this school." });
      if (student.currentClassId !== input.classId) throw new TRPCError({ code: "BAD_REQUEST", message: "The learner must belong to the selected class." });
      const [classRecord] = await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(and(eq(schoolClasses.id, input.classId), eq(schoolClasses.schoolId, school.id))).limit(1);
      if (!classRecord) throw new TRPCError({ code: "NOT_FOUND", message: "Class not found in this school." });
      const [termRecord] = await db.select({ id: terms.id, name: terms.name, academicYearId: terms.academicYearId }).from(terms).innerJoin(academicYears, eq(terms.academicYearId, academicYears.id)).where(and(eq(terms.id, input.termId), eq(terms.academicYearId, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1);
      if (!termRecord) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a term from the selected academic year." });
      let subjectRows = await db.select({ id: subjects.id, name: subjects.name, code: subjects.code }).from(studentSubjects).innerJoin(subjects, eq(studentSubjects.subjectId, subjects.id)).where(and(eq(studentSubjects.studentId, student.id), eq(subjects.schoolId, school.id))).orderBy(asc(subjects.name));
      if (!subjectRows.length) subjectRows = await db.select({ id: subjects.id, name: subjects.name, code: subjects.code }).from(teacherAssignments).innerJoin(subjects, eq(teacherAssignments.subjectId, subjects.id)).where(and(eq(teacherAssignments.classId, input.classId), eq(subjects.schoolId, school.id))).orderBy(asc(subjects.name));
      const uniqueSubjects = Array.from(new Map(subjectRows.map(subject => [subject.id, subject])).values());
      if (!uniqueSubjects.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "No subjects are assigned to this learner or class yet. Assign the learner's subjects in the Students workspace, or configure class subject assignments first." });
      const [existing] = await db.select({ id: reportCards.id, title: reportCards.title, resultSnapshot: reportCards.resultSnapshot, teacherComment: reportCards.teacherComment, publishedAt: reportCards.publishedAt }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.studentId, student.id), eq(reportCards.termId, input.termId))).limit(1);
      const savedBySubject = new Map<number, (typeof existing extends undefined ? never : NonNullable<typeof existing>["resultSnapshot"][number])>();
      for (const result of existing?.resultSnapshot ?? []) savedBySubject.set(result.subjectId, result);
      return {
        student,
        classRecord,
        term: termRecord,
        title: existing?.title ?? `${termRecord.name} Report Card`,
        teacherComment: existing?.teacherComment ?? "",
        existingReportCardId: existing?.id ?? null,
        wasPublished: Boolean(existing?.publishedAt),
        rows: uniqueSubjects.map(subject => {
          const saved = savedBySubject.get(subject.id);
          return { subjectId: subject.id, subject: subject.name, subjectCode: subject.code, score: saved?.score ?? null, maxMarks: saved?.maxMarks ?? 100, comment: saved?.comment ?? "" };
        }),
      };
    }),
    saveEditableSheet: protectedProcedure.input(z.object({
      studentId: z.number().int().positive(), academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive(),
      title: z.string().trim().min(2).max(140).optional(), teacherComment: z.string().trim().max(1200).optional(),
      rows: z.array(z.object({ subjectId: z.number().int().positive(), score: z.number().min(0).max(10000), maxMarks: z.number().positive().max(10000), comment: z.string().trim().max(500).optional() }).refine(row => row.score <= row.maxMarks, { message: "A subject score cannot exceed its maximum marks." })).min(1).max(100),
    })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const [student] = await db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName, currentClassId: students.currentClassId }).from(students).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id))).limit(1);
      if (!student) throw new TRPCError({ code: "NOT_FOUND", message: "Learner not found in this school." });
      if (student.currentClassId !== input.classId) throw new TRPCError({ code: "BAD_REQUEST", message: "The learner must belong to the selected class." });
      const [classRecord] = await db.select({ id: schoolClasses.id, classTeacherId: schoolClasses.classTeacherId }).from(schoolClasses).where(and(eq(schoolClasses.id, input.classId), eq(schoolClasses.schoolId, school.id))).limit(1);
      if (!classRecord) throw new TRPCError({ code: "NOT_FOUND", message: "Class not found in this school." });
      const [termRecord] = await db.select({ id: terms.id, name: terms.name, academicYearId: terms.academicYearId }).from(terms).innerJoin(academicYears, eq(terms.academicYearId, academicYears.id)).where(and(eq(terms.id, input.termId), eq(terms.academicYearId, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1);
      if (!termRecord) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a term from the selected academic year." });
      let subjectRows = await db.select({ id: subjects.id, name: subjects.name, code: subjects.code }).from(studentSubjects).innerJoin(subjects, eq(studentSubjects.subjectId, subjects.id)).where(and(eq(studentSubjects.studentId, student.id), eq(subjects.schoolId, school.id))).orderBy(asc(subjects.name));
      if (!subjectRows.length) subjectRows = await db.select({ id: subjects.id, name: subjects.name, code: subjects.code }).from(teacherAssignments).innerJoin(subjects, eq(teacherAssignments.subjectId, subjects.id)).where(and(eq(teacherAssignments.classId, input.classId), eq(subjects.schoolId, school.id))).orderBy(asc(subjects.name));
      const allowedSubjectIds = new Set(subjectRows.map(subject => subject.id));
      const submittedIds = input.rows.map(row => row.subjectId);
      if (!allowedSubjectIds.size) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "No subjects are assigned to this learner or class yet." });
      if (submittedIds.length !== allowedSubjectIds.size || new Set(submittedIds).size !== submittedIds.length || submittedIds.some(id => !allowedSubjectIds.has(id))) throw new TRPCError({ code: "BAD_REQUEST", message: "The editable sheet must contain exactly one mark for every subject assigned to this learner." });
      const assessmentDate = new Date().toISOString().slice(0, 10);
      const resultSnapshot = subjectRows.map(subject => {
        const entered = input.rows.find(row => row.subjectId === subject.id)!;
        const grade = calculateGrade(entered.score, entered.maxMarks, school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE);
        return { subjectId: subject.id, subject: subject.name, subjectCode: subject.code, score: entered.score, maxMarks: entered.maxMarks, grade: grade.grade, gradePoints: grade.points, assessment: "Term report mark", assessmentDate, comment: entered.comment?.trim() || null };
      });
      const subjectIds = resultSnapshot.map(row => row.subjectId);
      const subjectAssignments = await db.select({ subjectId: teacherAssignments.subjectId, teacherId: teacherAssignments.teacherId, termId: teacherAssignments.termId }).from(teacherAssignments).where(and(eq(teacherAssignments.schoolId, school.id), eq(teacherAssignments.classId, input.classId), eq(teacherAssignments.academicYearId, input.academicYearId), inArray(teacherAssignments.subjectId, subjectIds), or(eq(teacherAssignments.termId, input.termId), isNull(teacherAssignments.termId))));
      const candidateTeacherIds = Array.from(new Set([...subjectAssignments.map(assignment => assignment.teacherId), ...(classRecord.classTeacherId ? [classRecord.classTeacherId] : [])]));
      const validTeachers = candidateTeacherIds.length ? await db.select({ id: teachers.id }).from(teachers).where(and(eq(teachers.schoolId, school.id), eq(teachers.employmentStatus, "active"), inArray(teachers.id, candidateTeacherIds))) : [];
      const validTeacherIds = new Set(validTeachers.map(teacher => teacher.id));
      const assignmentTeacherBySubject = new Map<number, number>();
      for (const assignment of subjectAssignments) if (validTeacherIds.has(assignment.teacherId) && (!assignmentTeacherBySubject.has(assignment.subjectId) || assignment.termId === input.termId)) assignmentTeacherBySubject.set(assignment.subjectId, assignment.teacherId);
      let gradebookSyncedSubjectCount = 0;
      for (const row of resultSnapshot) {
        const teacherId = assignmentTeacherBySubject.get(row.subjectId) ?? (classRecord.classTeacherId && validTeacherIds.has(classRecord.classTeacherId) ? classRecord.classTeacherId : undefined);
        if (!teacherId) continue;
        const title = `Term Report - ${row.subjectCode}`;
        let [assessment] = await db.select({ id: assessments.id }).from(assessments).where(and(eq(assessments.schoolId, school.id), eq(assessments.academicYearId, input.academicYearId), eq(assessments.termId, input.termId), eq(assessments.classId, input.classId), eq(assessments.title, title))).limit(1);
        if (!assessment) {
          await db.insert(assessments).values({ schoolId: school.id, academicYearId: input.academicYearId, termId: input.termId, classId: input.classId, title, assessmentType: "exam", maxMarks: String(row.maxMarks), assessmentDate: toDate(assessmentDate), isPublished: false, createdByUserId: ctx.user.id });
          [assessment] = await db.select({ id: assessments.id }).from(assessments).where(and(eq(assessments.schoolId, school.id), eq(assessments.academicYearId, input.academicYearId), eq(assessments.termId, input.termId), eq(assessments.classId, input.classId), eq(assessments.title, title))).limit(1);
        }
        if (!assessment) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `The default assessment for ${row.subject} could not be created.` });
        const [existingMark] = await db.select({ id: marks.id }).from(marks).where(and(eq(marks.assessmentId, assessment.id), eq(marks.studentId, student.id), eq(marks.subjectId, row.subjectId))).limit(1);
        const markValues = { score: String(row.score), grade: row.grade, gradePoints: row.gradePoints, comment: row.comment, teacherId, updatedAt: new Date() };
        if (existingMark) await db.update(marks).set(markValues).where(eq(marks.id, existingMark.id));
        else await db.insert(marks).values({ assessmentId: assessment.id, studentId: student.id, subjectId: row.subjectId, ...markValues });
        gradebookSyncedSubjectCount += 1;
      }
      const summary = summarizeMarks(resultSnapshot.map(row => ({ score: row.score, maxMarks: row.maxMarks, points: row.gradePoints })));
      const values = {
        title: input.title?.trim() || `${termRecord.name} Report Card`, resultSnapshot,
        totalMarks: String(summary.total), averagePercentage: String(summary.average), meanPoints: String(summary.meanPoints),
        overallGrade: calculateGrade(summary.average, 100, school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE).grade,
        teacherComment: input.teacherComment?.trim() || null, publishedAt: null, updatedByUserId: ctx.user.id, updatedAt: new Date(),
      };
      const [existing] = await db.select({ id: reportCards.id }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.studentId, student.id), eq(reportCards.termId, input.termId))).limit(1);
      if (existing) await db.update(reportCards).set(values).where(eq(reportCards.id, existing.id));
      else await db.insert(reportCards).values({ schoolId: school.id, studentId: student.id, academicYearId: input.academicYearId, termId: input.termId, classId: input.classId, createdByUserId: ctx.user.id, ...values });
      const [saved] = await db.select({ id: reportCards.id }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.studentId, student.id), eq(reportCards.termId, input.termId))).limit(1);
      if (!saved) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Report card could not be saved." });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: existing ? "report_card.editable_sheet_updated" : "report_card.editable_sheet_saved", entityType: "reportCard", entityId: saved.id, metadata: { studentId: student.id, academicYearId: input.academicYearId, termId: input.termId, classId: input.classId, subjectCount: resultSnapshot.length, average: summary.average, overallGrade: values.overallGrade } });
      return { success: true, reportCardId: saved.id, updated: Boolean(existing), subjectCount: resultSnapshot.length, gradebookSyncedSubjectCount, average: summary.average, overallGrade: values.overallGrade };
    }),
    saveClassSheet: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive(), students: z.array(z.object({ studentId: z.number().int().positive(), rows: z.array(z.object({ subjectId: z.number().int().positive(), score: z.number().min(0).max(10000), maxMarks: z.number().positive().max(10000), comment: z.string().trim().max(500).optional() }).refine(row => row.score <= row.maxMarks, { message: "A mark cannot exceed its maximum." })).min(1).max(100) })).min(1).max(120) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const [classRecord] = await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream, classTeacherId: schoolClasses.classTeacherId }).from(schoolClasses).where(and(eq(schoolClasses.id, input.classId), eq(schoolClasses.schoolId, school.id))).limit(1);
      if (!classRecord) throw new TRPCError({ code: "NOT_FOUND", message: "Class not found in this school." });
      const [termRecord] = await db.select({ id: terms.id, name: terms.name, academicYearId: terms.academicYearId }).from(terms).innerJoin(academicYears, eq(terms.academicYearId, academicYears.id)).where(and(eq(terms.id, input.termId), eq(terms.academicYearId, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1);
      if (!termRecord) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a term from the selected academic year." });
      const learners = await db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo }).from(students).where(and(eq(students.schoolId, school.id), eq(students.currentClassId, input.classId), eq(students.status, "active"))).orderBy(asc(students.lastName), asc(students.firstName), asc(students.admissionNo));
      if (!learners.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "There are no active learners in this class." });
      if (learners.length > 120) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This class exceeds the editable sheet limit. Contact your administrator." });
      const submittedIds = input.students.map(row => row.studentId);
      if (submittedIds.length !== learners.length || new Set(submittedIds).size !== submittedIds.length || learners.some(learner => !submittedIds.includes(learner.id))) throw new TRPCError({ code: "BAD_REQUEST", message: "The class sheet must contain every active learner exactly once. Refresh the sheet and try again." });
      const learnerIds = learners.map(learner => learner.id);
      const enrolled = await db.select({ studentId: studentSubjects.studentId, subjectId: subjects.id, subject: subjects.name, subjectCode: subjects.code }).from(studentSubjects).innerJoin(subjects, eq(studentSubjects.subjectId, subjects.id)).where(and(inArray(studentSubjects.studentId, learnerIds), eq(subjects.schoolId, school.id)));
      const assigned = await db.select({ subjectId: subjects.id, subject: subjects.name, subjectCode: subjects.code, teacherId: teacherAssignments.teacherId, termId: teacherAssignments.termId }).from(teacherAssignments).innerJoin(subjects, eq(teacherAssignments.subjectId, subjects.id)).where(and(eq(teacherAssignments.schoolId, school.id), eq(teacherAssignments.classId, input.classId), eq(teacherAssignments.academicYearId, input.academicYearId), or(eq(teacherAssignments.termId, input.termId), isNull(teacherAssignments.termId))));
      const enrolledByStudent = new Map<number, typeof enrolled>();
      for (const row of enrolled) enrolledByStudent.set(row.studentId, [...(enrolledByStudent.get(row.studentId) ?? []), row]);
      const subjectsByStudent = new Map<number, Array<{ id: number; subject: string; subjectCode: string }>>();
      const allSubjects = new Map<number, { id: number; subject: string; subjectCode: string }>();
      for (const learner of learners) {
        const source = enrolledByStudent.get(learner.id)?.length ? enrolledByStudent.get(learner.id)! : assigned;
        const list = Array.from(new Map(source.map(item => [item.subjectId, { id: item.subjectId, subject: item.subject, subjectCode: item.subjectCode }])).values());
        if (!list.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: `${learner.firstName} ${learner.lastName} has no subjects assigned. Allocate subjects before saving the class sheet.` });
        subjectsByStudent.set(learner.id, list);
        list.forEach(item => allSubjects.set(item.id, item));
        const learnerRows = input.students.find(item => item.studentId === learner.id)!.rows;
        const ids = learnerRows.map(row => row.subjectId);
        const expected = new Set(list.map(item => item.id));
        if (ids.length !== expected.size || new Set(ids).size !== ids.length || ids.some(id => !expected.has(id))) throw new TRPCError({ code: "BAD_REQUEST", message: `${learner.firstName} ${learner.lastName} must have exactly one mark for each assigned subject.` });
      }
      const maxMarksBySubject = new Map<number, number>();
      for (const student of input.students) for (const row of student.rows) {
        const previous = maxMarksBySubject.get(row.subjectId);
        if (previous !== undefined && previous !== row.maxMarks) throw new TRPCError({ code: "BAD_REQUEST", message: "Use one maximum-mark value for the same subject throughout the class sheet." });
        maxMarksBySubject.set(row.subjectId, row.maxMarks);
      }
      const validTeacherIds = new Set<number>();
      const candidateTeacherIds = Array.from(new Set([...assigned.map(row => row.teacherId), ...(classRecord.classTeacherId ? [classRecord.classTeacherId] : [])]));
      if (candidateTeacherIds.length) for (const teacher of await db.select({ id: teachers.id }).from(teachers).where(and(eq(teachers.schoolId, school.id), eq(teachers.employmentStatus, "active"), inArray(teachers.id, candidateTeacherIds)))) validTeacherIds.add(teacher.id);
      const teacherBySubject = new Map<number, number>();
      for (const row of assigned) if (validTeacherIds.has(row.teacherId) && (!teacherBySubject.has(row.subjectId) || row.termId === input.termId)) teacherBySubject.set(row.subjectId, row.teacherId);
      const assessmentIds = new Map<number, number>();
      const assessmentDate = new Date().toISOString().slice(0, 10);
      for (const subject of Array.from(allSubjects.values())) {
        if (!teacherBySubject.has(subject.id) && !(classRecord.classTeacherId && validTeacherIds.has(classRecord.classTeacherId))) continue;
        const title = `Term Report - ${subject.subjectCode}`;
        let [assessment] = await db.select({ id: assessments.id }).from(assessments).where(and(eq(assessments.schoolId, school.id), eq(assessments.academicYearId, input.academicYearId), eq(assessments.termId, input.termId), eq(assessments.classId, input.classId), eq(assessments.title, title))).limit(1);
        if (!assessment) {
          await db.insert(assessments).values({ schoolId: school.id, academicYearId: input.academicYearId, termId: input.termId, classId: input.classId, title, assessmentType: "exam", maxMarks: String(maxMarksBySubject.get(subject.id) ?? 100), assessmentDate: toDate(assessmentDate), isPublished: false, createdByUserId: ctx.user.id });
          [assessment] = await db.select({ id: assessments.id }).from(assessments).where(and(eq(assessments.schoolId, school.id), eq(assessments.academicYearId, input.academicYearId), eq(assessments.termId, input.termId), eq(assessments.classId, input.classId), eq(assessments.title, title))).limit(1);
        } else await db.update(assessments).set({ maxMarks: String(maxMarksBySubject.get(subject.id) ?? 100) }).where(eq(assessments.id, assessment.id));
        if (!assessment) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `The default assessment for ${subject.subject} could not be created.` });
        assessmentIds.set(subject.id, assessment.id);
      }
      let gradebookSyncedMarkCount = 0;
      const learnerMeans: number[] = [];
      for (const learner of learners) {
        const submitted = input.students.find(item => item.studentId === learner.id)!;
        const learnerSubjects = subjectsByStudent.get(learner.id)!;
        const resultSnapshot = learnerSubjects.map(subject => {
          const entered = submitted.rows.find(row => row.subjectId === subject.id)!;
          const grade = calculateGrade(entered.score, entered.maxMarks, school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE);
          return { subjectId: subject.id, subject: subject.subject, subjectCode: subject.subjectCode, score: entered.score, maxMarks: entered.maxMarks, grade: grade.grade, gradePoints: grade.points, assessment: "Term report mark", assessmentDate, comment: entered.comment?.trim() || null };
        });
        const summary = summarizeMarks(resultSnapshot.map(row => ({ score: row.score, maxMarks: row.maxMarks, points: row.gradePoints })));
        learnerMeans.push(summary.average);
        for (const row of resultSnapshot) {
          const assessmentId = assessmentIds.get(row.subjectId);
          const teacherId = teacherBySubject.get(row.subjectId) ?? (classRecord.classTeacherId && validTeacherIds.has(classRecord.classTeacherId) ? classRecord.classTeacherId : undefined);
          if (!assessmentId || !teacherId) continue;
          const [existingMark] = await db.select({ id: marks.id }).from(marks).where(and(eq(marks.assessmentId, assessmentId), eq(marks.studentId, learner.id), eq(marks.subjectId, row.subjectId))).limit(1);
          const values = { score: String(row.score), grade: row.grade, gradePoints: row.gradePoints, comment: row.comment, teacherId, updatedAt: new Date() };
          if (existingMark) await db.update(marks).set(values).where(eq(marks.id, existingMark.id));
          else await db.insert(marks).values({ assessmentId, studentId: learner.id, subjectId: row.subjectId, ...values });
          gradebookSyncedMarkCount += 1;
        }
        const [existing] = await db.select({ id: reportCards.id, title: reportCards.title, teacherComment: reportCards.teacherComment }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.studentId, learner.id), eq(reportCards.termId, input.termId))).limit(1);
        const values = { title: existing?.title ?? `${termRecord.name} Report Card`, resultSnapshot, totalMarks: String(summary.total), averagePercentage: String(summary.average), meanPoints: String(summary.meanPoints), overallGrade: calculateGrade(summary.average, 100, school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE).grade, teacherComment: existing?.teacherComment ?? null, publishedAt: null, updatedByUserId: ctx.user.id, updatedAt: new Date() };
        if (existing) await db.update(reportCards).set({ ...values, academicYearId: input.academicYearId, classId: input.classId }).where(eq(reportCards.id, existing.id));
        else await db.insert(reportCards).values({ schoolId: school.id, studentId: learner.id, academicYearId: input.academicYearId, termId: input.termId, classId: input.classId, createdByUserId: ctx.user.id, ...values });
      }
      const classMean = Number((learnerMeans.reduce((sum, value) => sum + value, 0) / learnerMeans.length).toFixed(2));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "report_card.class_sheet_saved", entityType: "reportCard", metadata: { classId: input.classId, academicYearId: input.academicYearId, termId: input.termId, learnerCount: learners.length, subjectCount: allSubjects.size, gradebookSyncedMarkCount, classMean } });
      return { success: true, learnerCount: learners.length, subjectCount: allSubjects.size, gradebookSyncedMarkCount, classMean, meanGrade: calculateGrade(classMean, 100, school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE).grade };
    }),
    classSheet: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive().optional(), form: z.enum(["Form 1", "Form 2", "Form 3", "Form 4"]).optional() }).refine(input => Boolean(input.classId) !== Boolean(input.form), { message: "Choose one class or one form." })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      const gradeScale = school.gradeScale?.length ? school.gradeScale : DEFAULT_KENYAN_GRADING_SCALE;
      if (input.classId) await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      else if (!administrativeRoles.includes(ctx.user.role as (typeof administrativeRoles)[number])) throw new TRPCError({ code: "FORBIDDEN", message: "Only school leadership can view results for an entire form." });
      const [termRecord] = await db.select({ id: terms.id, name: terms.name, academicYearId: terms.academicYearId }).from(terms).innerJoin(academicYears, eq(terms.academicYearId, academicYears.id)).where(and(eq(terms.id, input.termId), eq(terms.academicYearId, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1);
      if (!termRecord) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a term from the selected academic year." });
      const classRows = await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(input.classId ? and(eq(schoolClasses.schoolId, school.id), eq(schoolClasses.id, input.classId)) : and(eq(schoolClasses.schoolId, school.id), eq(schoolClasses.form, input.form!)));
      if (!classRows.length) throw new TRPCError({ code: "NOT_FOUND", message: "No classes were found in the selected scope." });
      const classIds = classRows.map(row => row.id);
      const learners = await db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo, classId: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(students).innerJoin(schoolClasses, eq(students.currentClassId, schoolClasses.id)).where(and(eq(students.schoolId, school.id), eq(students.status, "active"), inArray(students.currentClassId, classIds)));
      learners.sort((a, b) => a.form.localeCompare(b.form, undefined, { numeric: true }) || a.stream.localeCompare(b.stream) || a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName) || a.admissionNo.localeCompare(b.admissionNo));
      const makeGradeDistribution = (rows: Array<{ meanGrade: string | null }>) => {
        const gradedLearners = rows.filter(row => row.meanGrade !== null).length;
        const counts = new Map<string, number>();
        for (const row of rows) if (row.meanGrade !== null) counts.set(row.meanGrade, (counts.get(row.meanGrade) ?? 0) + 1);
        return { gradedLearners, bands: [...gradeScale].sort((a, b) => b.min - a.min).map(band => ({ grade: band.grade, count: counts.get(band.grade) ?? 0, percentage: gradedLearners ? Number(((counts.get(band.grade) ?? 0) / gradedLearners * 100).toFixed(1)) : 0 })) };
      };
      if (!learners.length) return { school: { name: school.name, code: school.code, logoUrl: school.logoKey ? `/manus-storage/${school.logoKey}` : null }, term: termRecord, scope: input.classId ? "class" as const : "form" as const, form: input.form ?? classRows[0].form, classes: classRows, subjects: [], students: [], classSummaries: [], scopeMean: null, studentsWithMarks: 0, totalMarkEntries: 0, gradeDistribution: makeGradeDistribution([]) };
      const learnerIds = learners.map(learner => learner.id);
      const enrolled = await db.select({ studentId: studentSubjects.studentId, subjectId: subjects.id, subject: subjects.name, subjectCode: subjects.code }).from(studentSubjects).innerJoin(subjects, eq(studentSubjects.subjectId, subjects.id)).where(and(inArray(studentSubjects.studentId, learnerIds), eq(subjects.schoolId, school.id)));
      const assignments = await db.select({ classId: teacherAssignments.classId, subjectId: subjects.id, subject: subjects.name, subjectCode: subjects.code }).from(teacherAssignments).innerJoin(subjects, eq(teacherAssignments.subjectId, subjects.id)).where(and(eq(teacherAssignments.schoolId, school.id), eq(teacherAssignments.academicYearId, input.academicYearId), inArray(teacherAssignments.classId, classIds), or(eq(teacherAssignments.termId, input.termId), isNull(teacherAssignments.termId))));
      const enrolledByStudent = new Map<number, Array<{ id: number; name: string; code: string }>>();
      for (const row of enrolled) enrolledByStudent.set(row.studentId, [...(enrolledByStudent.get(row.studentId) ?? []), { id: row.subjectId, name: row.subject, code: row.subjectCode }]);
      const assignedByClass = new Map<number, Array<{ id: number; name: string; code: string }>>();
      for (const row of assignments) assignedByClass.set(row.classId, [...(assignedByClass.get(row.classId) ?? []), { id: row.subjectId, name: row.subject, code: row.subjectCode }]);
      const subjectsByStudent = new Map<number, Array<{ id: number; name: string; code: string }>>();
      const allSubjects = new Map<number, { id: number; name: string; code: string }>();
      for (const learner of learners) {
        const list = enrolledByStudent.get(learner.id)?.length ? enrolledByStudent.get(learner.id)! : (assignedByClass.get(learner.classId) ?? []);
        const unique = Array.from(new Map(list.map(item => [item.id, item])).values()).sort((a, b) => a.name.localeCompare(b.name));
        subjectsByStudent.set(learner.id, unique);
        unique.forEach(subject => allSubjects.set(subject.id, subject));
      }
      const [savedCards, markRows] = await Promise.all([
        db.select({ studentId: reportCards.studentId, resultSnapshot: reportCards.resultSnapshot }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.academicYearId, input.academicYearId), eq(reportCards.termId, input.termId), inArray(reportCards.studentId, learnerIds))),
        db.select({ studentId: marks.studentId, subjectId: subjects.id, subject: subjects.name, subjectCode: subjects.code, score: marks.score, maxMarks: assessments.maxMarks, grade: marks.grade, gradePoints: marks.gradePoints, assessment: assessments.title, assessmentDate: assessments.assessmentDate, comment: marks.comment }).from(marks).innerJoin(assessments, eq(marks.assessmentId, assessments.id)).innerJoin(subjects, eq(marks.subjectId, subjects.id)).where(and(eq(assessments.schoolId, school.id), eq(assessments.academicYearId, input.academicYearId), eq(assessments.termId, input.termId), inArray(assessments.classId, classIds), inArray(marks.studentId, learnerIds))).orderBy(desc(assessments.assessmentDate)),
      ]);
      const marksByStudentSubject = new Map<string, any>();
      for (const row of markRows) { const key = `${row.studentId}:${row.subjectId}`; if (!marksByStudentSubject.has(key)) marksByStudentSubject.set(key, row); }
      for (const card of savedCards) for (const result of card.resultSnapshot ?? []) marksByStudentSubject.set(`${card.studentId}:${result.subjectId}`, result);
      const resultStudents = learners.map(learner => {
        const learnerSubjects = subjectsByStudent.get(learner.id) ?? [];
        const marksForLearner = learnerSubjects.map(subject => {
          const saved = marksByStudentSubject.get(`${learner.id}:${subject.id}`);
          return { subjectId: subject.id, subject: subject.name, subjectCode: subject.code, score: saved ? Number(saved.score) : null, maxMarks: saved ? Number(saved.maxMarks) : 100, grade: saved?.grade ?? null, gradePoints: saved?.gradePoints ?? null, comment: saved?.comment ?? null };
        });
        const marked = marksForLearner.filter(row => row.score !== null && row.maxMarks > 0);
        const meanPercentage = marked.length ? Number((marked.reduce((sum, row) => sum + row.score! / row.maxMarks * 100, 0) / marked.length).toFixed(2)) : null;
        return { ...learner, subjects: marksForLearner, subjectCount: learnerSubjects.length, marksEntered: marked.length, meanPercentage, meanGrade: meanPercentage === null ? null : calculateGrade(meanPercentage, 100, gradeScale).grade };
      });
      const summarise = (rows: typeof resultStudents) => {
        const withMarks = rows.filter(row => row.meanPercentage !== null);
        return { totalStudents: rows.length, studentsWithMarks: withMarks.length, averagePercentage: withMarks.length ? Number((withMarks.reduce((sum, row) => sum + row.meanPercentage!, 0) / withMarks.length).toFixed(2)) : null, meanGrade: withMarks.length ? calculateGrade(withMarks.reduce((sum, row) => sum + row.meanPercentage!, 0) / withMarks.length, 100, gradeScale).grade : null };
      };
      const classSummaries = classRows.map(classRow => ({ classId: classRow.id, form: classRow.form, stream: classRow.stream, ...summarise(resultStudents.filter(learner => learner.classId === classRow.id)) }));
      const summary = summarise(resultStudents);
      return { school: { name: school.name, code: school.code, logoUrl: school.logoKey ? `/manus-storage/${school.logoKey}` : null }, term: termRecord, scope: input.classId ? "class" as const : "form" as const, form: input.form ?? classRows[0].form, classes: classRows, subjects: Array.from(allSubjects.values()).sort((a, b) => a.name.localeCompare(b.name)), students: resultStudents, classSummaries, scopeMean: summary.averagePercentage, studentsWithMarks: summary.studentsWithMarks, totalMarkEntries: resultStudents.reduce((sum, learner) => sum + learner.marksEntered, 0), gradeDistribution: makeGradeDistribution(resultStudents) };
    }),
    preview: protectedProcedure.input(z.object({ studentId: z.number().int().positive(), academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive(), title: z.string().trim().min(2).max(140).optional(), teacherComment: z.string().trim().max(1200).optional() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const [student] = await db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo, currentClassId: students.currentClassId }).from(students).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id))).limit(1);
      if (!student) throw new TRPCError({ code: "NOT_FOUND", message: "Learner not found in this school." });
      if (student.currentClassId !== input.classId) throw new TRPCError({ code: "BAD_REQUEST", message: "The learner must belong to the selected class." });
      const [classRecord] = await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(and(eq(schoolClasses.id, input.classId), eq(schoolClasses.schoolId, school.id))).limit(1);
      if (!classRecord) throw new TRPCError({ code: "NOT_FOUND", message: "Class not found in this school." });
      const [termRecord] = await db.select({ id: terms.id, name: terms.name, academicYearId: terms.academicYearId }).from(terms).innerJoin(academicYears, eq(terms.academicYearId, academicYears.id)).where(and(eq(terms.id, input.termId), eq(terms.academicYearId, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1);
      if (!termRecord) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a term from the selected academic year." });
      const markRows = await db.select({ subjectId: subjects.id, subject: subjects.name, subjectCode: subjects.code, assessment: assessments.title, assessmentDate: assessments.assessmentDate, score: marks.score, maxMarks: assessments.maxMarks, grade: marks.grade, gradePoints: marks.gradePoints, comment: marks.comment }).from(marks).innerJoin(assessments, eq(marks.assessmentId, assessments.id)).innerJoin(subjects, eq(marks.subjectId, subjects.id)).where(and(eq(assessments.schoolId, school.id), eq(assessments.academicYearId, input.academicYearId), eq(assessments.termId, input.termId), eq(assessments.classId, input.classId), eq(marks.studentId, input.studentId))).orderBy(asc(subjects.name), asc(assessments.assessmentDate));
      if (!markRows.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Enter at least one mark for this learner before previewing a report card." });
      const resultSnapshot = markRows.map(row => ({ subjectId: row.subjectId, subject: row.subject, subjectCode: row.subjectCode, score: Number(row.score), maxMarks: Number(row.maxMarks), grade: row.grade, gradePoints: row.gradePoints, assessment: row.assessment, assessmentDate: row.assessmentDate.toISOString().slice(0, 10), comment: row.comment ?? null }));
      const summary = summarizeMarks(resultSnapshot.map(row => ({ score: row.score, maxMarks: row.maxMarks, points: row.gradePoints })));
      return { school: { name: school.name, code: school.code, phone: school.phone, email: school.email, address: school.address, logoUrl: school.logoKey ? `/manus-storage/${school.logoKey}` : null }, student, classRecord, term: termRecord, title: input.title?.trim() || `${termRecord.name} Report Card`, resultSnapshot, totalMarks: summary.total, averagePercentage: summary.average, meanPoints: summary.meanPoints, overallGrade: calculateGrade(summary.average, 100, school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE).grade, teacherComment: input.teacherComment?.trim() || null };
    }),
    batchGenerate: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive(), title: z.string().trim().min(2).max(140).optional(), teacherComment: z.string().trim().max(1200).optional() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const [classRecord] = await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(and(eq(schoolClasses.id, input.classId), eq(schoolClasses.schoolId, school.id))).limit(1);
      if (!classRecord) throw new TRPCError({ code: "NOT_FOUND", message: "Class not found in this school." });
      const [termRecord] = await db.select({ id: terms.id, name: terms.name, academicYearId: terms.academicYearId }).from(terms).innerJoin(academicYears, eq(terms.academicYearId, academicYears.id)).where(and(eq(terms.id, input.termId), eq(terms.academicYearId, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1);
      if (!termRecord) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a term from the selected academic year." });
      const classStudents = await db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo }).from(students).where(and(eq(students.schoolId, school.id), eq(students.currentClassId, input.classId), eq(students.status, "active"))).orderBy(asc(students.lastName), asc(students.firstName));
      if (!classStudents.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "There are no active learners in the selected class." });
      const results: Array<{ studentId: number; learner: string; admissionNo: string; status: "created" | "updated" | "skipped"; reason?: string }> = [];
      let created = 0;
      let updated = 0;
      const markRows = await db.select({ studentId: marks.studentId, subjectId: subjects.id, subject: subjects.name, subjectCode: subjects.code, assessment: assessments.title, assessmentDate: assessments.assessmentDate, score: marks.score, maxMarks: assessments.maxMarks, grade: marks.grade, gradePoints: marks.gradePoints, comment: marks.comment }).from(marks).innerJoin(assessments, eq(marks.assessmentId, assessments.id)).innerJoin(subjects, eq(marks.subjectId, subjects.id)).where(and(eq(assessments.schoolId, school.id), eq(assessments.academicYearId, input.academicYearId), eq(assessments.termId, input.termId), eq(assessments.classId, input.classId))).orderBy(asc(marks.studentId), asc(subjects.name), asc(assessments.assessmentDate));
      for (const student of classStudents) {
        const learnerMarks = markRows.filter(row => row.studentId === student.id);
        const learner = `${student.firstName} ${student.lastName}`;
        if (!learnerMarks.length) {
          results.push({ studentId: student.id, learner, admissionNo: student.admissionNo, status: "skipped", reason: "No marks entered for this learner." });
          continue;
        }
        const resultSnapshot = learnerMarks.map(row => ({ subjectId: row.subjectId, subject: row.subject, subjectCode: row.subjectCode, score: Number(row.score), maxMarks: Number(row.maxMarks), grade: row.grade, gradePoints: row.gradePoints, assessment: row.assessment, assessmentDate: row.assessmentDate.toISOString().slice(0, 10), comment: row.comment ?? null }));
        const summary = summarizeMarks(resultSnapshot.map(row => ({ score: row.score, maxMarks: row.maxMarks, points: row.gradePoints })));
        const values = { title: input.title?.trim() || `${termRecord.name} Report Card`, resultSnapshot, totalMarks: String(summary.total), averagePercentage: String(summary.average), meanPoints: String(summary.meanPoints), overallGrade: calculateGrade(summary.average, 100, school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE).grade, teacherComment: input.teacherComment?.trim() || null, publishedAt: null, updatedByUserId: ctx.user.id };
        const [existing] = await db.select({ id: reportCards.id }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.studentId, student.id), eq(reportCards.termId, input.termId))).limit(1);
        if (existing) {
          await db.update(reportCards).set(values).where(eq(reportCards.id, existing.id));
          updated += 1;
          results.push({ studentId: student.id, learner, admissionNo: student.admissionNo, status: "updated" });
        } else {
          await db.insert(reportCards).values({ schoolId: school.id, studentId: student.id, academicYearId: input.academicYearId, termId: input.termId, classId: input.classId, createdByUserId: ctx.user.id, ...values });
          created += 1;
          results.push({ studentId: student.id, learner, admissionNo: student.admissionNo, status: "created" });
        }
      }
      const skipped = results.length - created - updated;
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "report_card.batch_generated", entityType: "reportCard", metadata: { classId: input.classId, academicYearId: input.academicYearId, termId: input.termId, totalLearners: classStudents.length, created, updated, skipped } });
      return { success: true, created, updated, skipped, results };
    }),
    batchStatus: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const rows = await db.select({ id: reportCards.id, publishedAt: reportCards.publishedAt }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.academicYearId, input.academicYearId), eq(reportCards.termId, input.termId), eq(reportCards.classId, input.classId)));
      const published = rows.filter(row => Boolean(row.publishedAt)).length;
      return { total: rows.length, published, drafts: rows.length - published };
    }),
    publishBatch: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const drafts = await db.select({ id: reportCards.id }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.academicYearId, input.academicYearId), eq(reportCards.termId, input.termId), eq(reportCards.classId, input.classId), isNull(reportCards.publishedAt)));
      if (!drafts.length) return { success: true, published: 0, message: "No unpublished report cards are waiting for release." };
      const publishedAt = new Date();
      await db.update(reportCards).set({ publishedAt, updatedByUserId: ctx.user.id }).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.academicYearId, input.academicYearId), eq(reportCards.termId, input.termId), eq(reportCards.classId, input.classId), isNull(reportCards.publishedAt)));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "report_card.batch_published", entityType: "reportCard", metadata: { classId: input.classId, academicYearId: input.academicYearId, termId: input.termId, count: drafts.length } });
      return { success: true, published: drafts.length, message: `${drafts.length} report card${drafts.length === 1 ? "" : "s"} released to learners.` };
    }),
    unpublishBatch: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const published = await db.select({ id: reportCards.id }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.academicYearId, input.academicYearId), eq(reportCards.termId, input.termId), eq(reportCards.classId, input.classId), isNotNull(reportCards.publishedAt)));
      if (!published.length) return { success: true, unpublished: 0, message: "No published report cards were found for this batch." };
      await db.update(reportCards).set({ publishedAt: null, updatedByUserId: ctx.user.id }).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.academicYearId, input.academicYearId), eq(reportCards.termId, input.termId), eq(reportCards.classId, input.classId), isNotNull(reportCards.publishedAt)));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "report_card.batch_unpublished", entityType: "reportCard", metadata: { classId: input.classId, academicYearId: input.academicYearId, termId: input.termId, count: published.length } });
      return { success: true, unpublished: published.length, message: `${published.length} report card${published.length === 1 ? "" : "s"} returned to draft review.` };
    }),
    create: protectedProcedure.input(z.object({ studentId: z.number().int().positive(), academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive(), title: z.string().trim().min(2).max(140).optional(), teacherComment: z.string().trim().max(1200).optional() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const [student] = await db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo, currentClassId: students.currentClassId }).from(students).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id))).limit(1);
      if (!student) throw new TRPCError({ code: "NOT_FOUND", message: "Learner not found in this school." });
      if (student.currentClassId !== input.classId) throw new TRPCError({ code: "BAD_REQUEST", message: "The learner must belong to the selected class." });
      const [classRecord] = await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(and(eq(schoolClasses.id, input.classId), eq(schoolClasses.schoolId, school.id))).limit(1);
      if (!classRecord) throw new TRPCError({ code: "NOT_FOUND", message: "Class not found in this school." });
      const [termRecord] = await db.select({ id: terms.id, name: terms.name, academicYearId: terms.academicYearId }).from(terms).innerJoin(academicYears, eq(terms.academicYearId, academicYears.id)).where(and(eq(terms.id, input.termId), eq(terms.academicYearId, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1);
      if (!termRecord) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a term from the selected academic year." });
      const markRows = await db.select({ subjectId: subjects.id, subject: subjects.name, subjectCode: subjects.code, assessment: assessments.title, assessmentDate: assessments.assessmentDate, score: marks.score, maxMarks: assessments.maxMarks, grade: marks.grade, gradePoints: marks.gradePoints, comment: marks.comment }).from(marks).innerJoin(assessments, eq(marks.assessmentId, assessments.id)).innerJoin(subjects, eq(marks.subjectId, subjects.id)).where(and(eq(assessments.schoolId, school.id), eq(assessments.academicYearId, input.academicYearId), eq(assessments.termId, input.termId), eq(assessments.classId, input.classId), eq(marks.studentId, input.studentId))).orderBy(asc(subjects.name), asc(assessments.assessmentDate));
      if (!markRows.length) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Enter at least one mark for this learner before creating a report card." });
      const resultSnapshot = markRows.map(row => ({ subjectId: row.subjectId, subject: row.subject, subjectCode: row.subjectCode, score: Number(row.score), maxMarks: Number(row.maxMarks), grade: row.grade, gradePoints: row.gradePoints, assessment: row.assessment, assessmentDate: row.assessmentDate.toISOString().slice(0, 10), comment: row.comment ?? null }));
      const summary = summarizeMarks(resultSnapshot.map(row => ({ score: row.score, maxMarks: row.maxMarks, points: row.gradePoints })));
      const overallGrade = calculateGrade(summary.average, 100, school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE).grade;
      const values = { title: input.title?.trim() || `${termRecord.name} Report Card`, resultSnapshot, totalMarks: String(summary.total), averagePercentage: String(summary.average), meanPoints: String(summary.meanPoints), overallGrade, teacherComment: input.teacherComment?.trim() || null, updatedByUserId: ctx.user.id };
      const [existing] = await db.select({ id: reportCards.id }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.studentId, input.studentId), eq(reportCards.termId, input.termId))).limit(1);
      if (existing) await db.update(reportCards).set(values).where(eq(reportCards.id, existing.id));
      else await db.insert(reportCards).values({ schoolId: school.id, studentId: input.studentId, academicYearId: input.academicYearId, termId: input.termId, classId: input.classId, createdByUserId: ctx.user.id, ...values });
      const [saved] = await db.select({ id: reportCards.id }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.studentId, input.studentId), eq(reportCards.termId, input.termId))).limit(1);
      if (!saved) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Report card could not be saved." });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: existing ? "report_card.updated" : "report_card.created", entityType: "reportCard", entityId: saved.id, metadata: { studentId: student.id, academicYearId: input.academicYearId, termId: input.termId, classId: classRecord.id, subjectCount: resultSnapshot.length, average: summary.average, overallGrade } });
      return { success: true, reportCardId: saved.id, updated: Boolean(existing) };
    }),
    mine: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, ["student"]);
      const { db, school } = await getOperatingSchool();
      const studentIds = await getLinkedStudentIds(ctx.user.id, ctx.user.role);
      if (!studentIds.length) return { school: { name: school.name, code: school.code, phone: school.phone, email: school.email, address: school.address, logoUrl: school.logoKey ? `/manus-storage/${school.logoKey}` : null }, reportCards: [] };
      const rows = await db.select({ id: reportCards.id, studentId: reportCards.studentId, studentFirstName: students.firstName, studentLastName: students.lastName, admissionNo: students.admissionNo, title: reportCards.title, academicYearId: reportCards.academicYearId, academicYear: academicYears.name, termId: reportCards.termId, term: terms.name, form: schoolClasses.form, stream: schoolClasses.stream, resultSnapshot: reportCards.resultSnapshot, totalMarks: reportCards.totalMarks, averagePercentage: reportCards.averagePercentage, meanPoints: reportCards.meanPoints, overallGrade: reportCards.overallGrade, teacherComment: reportCards.teacherComment, publishedAt: reportCards.publishedAt }).from(reportCards).innerJoin(students, eq(reportCards.studentId, students.id)).innerJoin(academicYears, eq(reportCards.academicYearId, academicYears.id)).innerJoin(terms, eq(reportCards.termId, terms.id)).innerJoin(schoolClasses, eq(reportCards.classId, schoolClasses.id)).where(and(eq(reportCards.schoolId, school.id), inArray(reportCards.studentId, studentIds), isNotNull(reportCards.publishedAt))).orderBy(desc(reportCards.publishedAt)).limit(20);
      return { school: { name: school.name, code: school.code, phone: school.phone, email: school.email, address: school.address, logoUrl: school.logoKey ? `/manus-storage/${school.logoKey}` : null }, reportCards: rows };
    }),
    exportPdf: protectedProcedure.input(z.object({ reportCardId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["student"]);
      const { db, school } = await getOperatingSchool();
      const studentIds = await getLinkedStudentIds(ctx.user.id, ctx.user.role);
      if (!studentIds.length) throw new TRPCError({ code: "NOT_FOUND", message: "Report card not found." });
      const [reportCard] = await db.select({ id: reportCards.id, schoolId: reportCards.schoolId, studentId: reportCards.studentId }).from(reportCards).where(and(eq(reportCards.id, input.reportCardId), eq(reportCards.schoolId, school.id), inArray(reportCards.studentId, studentIds))).limit(1);
      if (!reportCard || reportCard.schoolId !== school.id) throw new TRPCError({ code: "NOT_FOUND", message: "Report card not found." });
      await db.insert(reportExports).values({ schoolId: school.id, userId: ctx.user.id, reportType: "student_report_card", format: "pdf", filters: { reportCardId: String(input.reportCardId), studentId: String(reportCard.studentId) } });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "student.report_card_generated", entityType: "reportCard", entityId: input.reportCardId, metadata: { studentId: reportCard.studentId, format: "pdf" } });
      return { success: true };
    }),
  }),

  attendance: router({
    mark: protectedProcedure.input(z.object({ classId: z.number().int().positive(), attendanceDate: dateSchema, records: z.array(z.object({ studentId: z.number().int().positive(), status: z.enum(["present", "absent", "late"]), absenceReason: z.string().max(300).optional() })).min(1).max(200) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const classStudents = await db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName }).from(students).where(and(eq(students.currentClassId, input.classId), eq(students.schoolId, school.id)));
      const allowed = new Set(classStudents.map(row => row.id));
      if (input.records.some(record => !allowed.has(record.studentId))) throw new TRPCError({ code: "BAD_REQUEST", message: "Attendance may only be recorded for students in the selected class." });
      await db.transaction(async tx => {
        for (const record of input.records) {
          const attendanceDate = toDate(input.attendanceDate);
          const [existing] = await tx.select({ id: attendanceRecords.id, status: attendanceRecords.status }).from(attendanceRecords).where(and(eq(attendanceRecords.studentId, record.studentId), eq(attendanceRecords.attendanceDate, attendanceDate))).limit(1);
          if (existing) await tx.update(attendanceRecords).set({ classId: input.classId, status: record.status, absenceReason: record.absenceReason, markedByUserId: ctx.user.id }).where(eq(attendanceRecords.id, existing.id));
          else await tx.insert(attendanceRecords).values({ classId: input.classId, studentId: record.studentId, attendanceDate, status: record.status, absenceReason: record.absenceReason, markedByUserId: ctx.user.id });
          if (shouldNotifyGuardianOfAbsence(existing?.status, record.status)) {
            const learner = classStudents.find(row => row.id === record.studentId)!;
            const guardiansWithAccounts = await tx.select({ userId: guardians.userId }).from(studentGuardians)
              .innerJoin(guardians, eq(studentGuardians.guardianId, guardians.id)).innerJoin(users, eq(guardians.userId, users.id))
              .where(and(eq(studentGuardians.studentId, record.studentId), eq(guardians.schoolId, school.id), eq(users.schoolId, school.id), eq(users.role, "parent"), isNotNull(guardians.userId)));
            const recipientIds = Array.from(new Set(guardiansWithAccounts.map(row => row.userId).filter((id): id is number => id !== null)));
            if (recipientIds.length) await tx.insert(notifications).values(recipientIds.map(userId => ({ userId, category: "attendance" as const, title: `Attendance update: ${learner.firstName} ${learner.lastName}`, body: `An absence was recorded for ${learner.firstName} ${learner.lastName} on ${input.attendanceDate}. Contact the school if you need help or believe this record is incorrect.`, link: "/" })));
          }
        }
      });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "attendance.recorded", entityType: "attendance", metadata: { classId: input.classId, attendanceDate: input.attendanceDate, count: input.records.length } });
      return { saved: input.records.length };
    }),
    classSummary: protectedProcedure.input(z.object({ classId: z.number().int().positive(), from: dateSchema.optional(), to: dateSchema.optional() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const { db } = await getOperatingSchool();
      const rows = await db.select({ studentId: attendanceRecords.studentId, status: attendanceRecords.status, date: attendanceRecords.attendanceDate }).from(attendanceRecords).where(eq(attendanceRecords.classId, input.classId));
      const filtered = rows.filter(row => {
        const date = row.date.toISOString().slice(0, 10);
        return (!input.from || date >= input.from) && (!input.to || date <= input.to);
      });
      return { records: filtered, ...summarizeAttendance(filtered.map(row => ({ studentId: row.studentId, status: row.status }))) };
    }),
  }),

  finance: router({
    structures: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, financeRoles);
      const { db, school } = await getOperatingSchool();
      return db.select({ id: feeStructures.id, name: feeStructures.name, amount: feeStructures.amount, classId: feeStructures.classId, academicYearId: feeStructures.academicYearId, termId: feeStructures.termId, dueDate: feeStructures.dueDate }).from(feeStructures).where(eq(feeStructures.schoolId, school.id)).orderBy(desc(feeStructures.createdAt)).limit(200);
    }),
    createFeeStructure: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive(), name: z.string().min(2).max(120), amount: z.number().positive().max(10_000_000), dueDate: dateSchema.optional() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, financeRoles);
      const { db, school } = await getOperatingSchool();
      await db.insert(feeStructures).values({ schoolId: school.id, academicYearId: input.academicYearId, termId: input.termId, classId: input.classId, name: input.name, amount: String(input.amount), dueDate: input.dueDate ? toDate(input.dueDate) : undefined });
      const [structure] = await db.select().from(feeStructures).where(and(eq(feeStructures.schoolId, school.id), eq(feeStructures.name, input.name))).orderBy(desc(feeStructures.id)).limit(1);
      const classStudents = await db.select({ id: students.id }).from(students).where(and(eq(students.currentClassId, input.classId), eq(students.status, "active")));
      if (structure && classStudents.length) await db.insert(studentFeeAccounts).values(classStudents.map(student => ({ studentId: student.id, feeStructureId: structure.id, amountDue: String(input.amount), dueDate: input.dueDate ? toDate(input.dueDate) : undefined })));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "fee_structure.created", entityType: "feeStructure", entityId: structure?.id, metadata: { classId: input.classId, amount: input.amount } });
      return { feeStructureId: structure?.id, accountsCreated: classStudents.length };
    }),
    createAccount: protectedProcedure.input(z.object({ studentId: z.number().int().positive(), feeStructureId: z.number().int().positive(), amountDue: z.number().positive().max(10_000_000), dueDate: dateSchema.optional() })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, financeRoles);
      const { db, school } = await getOperatingSchool();
      const [student] = await db.select({ id: students.id, currentClassId: students.currentClassId }).from(students).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id))).limit(1);
      const [structure] = await db.select({ id: feeStructures.id, classId: feeStructures.classId }).from(feeStructures).where(and(eq(feeStructures.id, input.feeStructureId), eq(feeStructures.schoolId, school.id))).limit(1);
      if (!student || !structure) throw new TRPCError({ code: "NOT_FOUND", message: "Learner or fee structure not found." });
      if (!student.currentClassId || student.currentClassId !== structure.classId) throw new TRPCError({ code: "BAD_REQUEST", message: "The fee structure must belong to the learner's current class." });
      const [existing] = await db.select({ id: studentFeeAccounts.id }).from(studentFeeAccounts).where(and(eq(studentFeeAccounts.studentId, input.studentId), eq(studentFeeAccounts.feeStructureId, input.feeStructureId))).limit(1);
      if (existing) throw new TRPCError({ code: "CONFLICT", message: "This learner already has an account for the selected fee structure. Use the balance correction workflow instead." });
      await db.insert(studentFeeAccounts).values({ studentId: input.studentId, feeStructureId: input.feeStructureId, amountDue: String(input.amountDue), dueDate: input.dueDate ? toDate(input.dueDate) : undefined, status: "unpaid" });
      const [account] = await db.select({ id: studentFeeAccounts.id }).from(studentFeeAccounts).where(and(eq(studentFeeAccounts.studentId, input.studentId), eq(studentFeeAccounts.feeStructureId, input.feeStructureId))).orderBy(desc(studentFeeAccounts.id)).limit(1);
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "fee_account.created", entityType: "studentFeeAccount", entityId: account?.id, metadata: { studentId: input.studentId, feeStructureId: input.feeStructureId, amountDue: input.amountDue, dueDate: input.dueDate } });
      return { success: true, accountId: account?.id };
    }),
    recordPayment: protectedProcedure.input(z.object({ studentFeeAccountId: z.number().int().positive(), amount: z.number().positive().max(10_000_000), method: z.enum(["mpesa", "bank", "cash", "other"]), reference: z.string().max(100).optional(), payerName: z.string().max(160).optional(), paymentDate: dateSchema })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, financeRoles);
      const { db, school } = await getOperatingSchool();
      const [account] = await db.select({ id: studentFeeAccounts.id, studentId: studentFeeAccounts.studentId, amountDue: studentFeeAccounts.amountDue, amountPaid: studentFeeAccounts.amountPaid }).from(studentFeeAccounts).innerJoin(students, eq(studentFeeAccounts.studentId, students.id)).where(and(eq(studentFeeAccounts.id, input.studentFeeAccountId), eq(students.schoolId, school.id))).limit(1);
      if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "Fee account not found." });
      const paymentUpdate = applyPayment(Number(account.amountDue), Number(account.amountPaid), input.amount);
      const receiptNo = receiptNumber();
      await db.insert(payments).values({ studentFeeAccountId: account.id, studentId: account.studentId, amount: String(input.amount), method: input.method, reference: input.reference, payerName: input.payerName, receiptNo, paymentDate: toDate(input.paymentDate), receivedByUserId: ctx.user.id, providerReference: input.method === "mpesa" ? input.reference : undefined });
      const [payment] = await db.select().from(payments).where(eq(payments.receiptNo, receiptNo)).limit(1);
      await db.update(studentFeeAccounts).set({ amountPaid: String(paymentUpdate.newPaid), status: paymentUpdate.status }).where(eq(studentFeeAccounts.id, account.id));
      if (payment) await db.insert(receipts).values({ paymentId: payment.id, receiptNo, issuedByUserId: ctx.user.id });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "payment.recorded", entityType: "payment", entityId: payment?.id, metadata: { receiptNo, method: input.method, amount: input.amount } });
      return { receiptNo, balance: paymentUpdate.balance };
    }),
    adjustAccount: protectedProcedure.input(z.object({ studentFeeAccountId: z.number().int().positive(), amountDue: z.number().min(0).max(10_000_000), reason: z.string().min(5).max(500) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "bursar"]);
      const { db, school } = await getOperatingSchool();
      const [account] = await db.select({ id: studentFeeAccounts.id, amountDue: studentFeeAccounts.amountDue, amountPaid: studentFeeAccounts.amountPaid }).from(studentFeeAccounts).innerJoin(students, eq(studentFeeAccounts.studentId, students.id)).where(and(eq(studentFeeAccounts.id, input.studentFeeAccountId), eq(students.schoolId, school.id))).limit(1);
      if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "Fee account not found." });
      const paid = Number(account.amountPaid);
      let adjustment: ReturnType<typeof adjustFeeDue>;
      try {
        adjustment = adjustFeeDue(paid, input.amountDue);
      } catch (error) {
        throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? `${error.message} Issue a documented refund or credit separately.` : "Invalid fee adjustment." });
      }
      await db.update(studentFeeAccounts).set({ amountDue: String(input.amountDue), status: adjustment.status }).where(eq(studentFeeAccounts.id, account.id));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "fee_account.adjusted", entityType: "studentFeeAccount", entityId: account.id, metadata: { previousAmountDue: Number(account.amountDue), newAmountDue: input.amountDue, amountPaid: paid, reason: input.reason } });
      return { success: true, balance: adjustment.balance };
    }),
    mine: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "parent" && ctx.user.role !== "student") requireRole(ctx.user, financeRoles);
      const { db, school } = await getOperatingSchool();
      const linked = await getLinkedStudentIds(ctx.user.id, ctx.user.role);
      if ((ctx.user.role === "parent" || ctx.user.role === "student") && !linked.length) return [];
      const condition = linked.length ? inArray(studentFeeAccounts.studentId, linked) : eq(students.schoolId, school.id);
      return db.select({ id: studentFeeAccounts.id, studentId: students.id, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo, due: studentFeeAccounts.amountDue, paid: studentFeeAccounts.amountPaid, status: studentFeeAccounts.status, feeName: feeStructures.name }).from(studentFeeAccounts).innerJoin(students, eq(studentFeeAccounts.studentId, students.id)).innerJoin(feeStructures, eq(studentFeeAccounts.feeStructureId, feeStructures.id)).where(condition).orderBy(asc(students.lastName));
    }),
    payments: protectedProcedure.input(z.object({ studentId: z.number().int().positive().optional() }).optional()).query(async ({ ctx, input }) => {
      requireRole(ctx.user, financeRoles);
      const { db, school } = await getOperatingSchool();
      return db.select({ id: payments.id, studentId: payments.studentId, receiptNo: payments.receiptNo, amount: payments.amount, method: payments.method, reference: payments.reference, payerName: payments.payerName, paymentDate: payments.paymentDate, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo, feeName: feeStructures.name }).from(payments).innerJoin(students, eq(payments.studentId, students.id)).innerJoin(studentFeeAccounts, eq(payments.studentFeeAccountId, studentFeeAccounts.id)).innerJoin(feeStructures, eq(studentFeeAccounts.feeStructureId, feeStructures.id)).where(and(eq(students.schoolId, school.id), ...(input?.studentId ? [eq(payments.studentId, input.studentId)] : []))).orderBy(desc(payments.paymentDate), desc(payments.id)).limit(200);
    }),
    studentStatement: protectedProcedure.input(z.object({ studentId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      await assertStudentVisibility(ctx.user.id, ctx.user.role, input.studentId);
      const { db, school } = await getOperatingSchool();
      const [student] = await db.select({ id: students.id, admissionNo: students.admissionNo, firstName: students.firstName, lastName: students.lastName }).from(students).where(and(eq(students.id, input.studentId), eq(students.schoolId, school.id))).limit(1);
      if (!student) throw new TRPCError({ code: "NOT_FOUND", message: "Learner not found." });
      const [accounts, paymentRows] = await Promise.all([
        db.select({ feeName: feeStructures.name, due: studentFeeAccounts.amountDue, paid: studentFeeAccounts.amountPaid, status: studentFeeAccounts.status }).from(studentFeeAccounts).innerJoin(feeStructures, eq(studentFeeAccounts.feeStructureId, feeStructures.id)).where(eq(studentFeeAccounts.studentId, input.studentId)),
        db.select({ id: payments.id, receiptNo: payments.receiptNo, amount: payments.amount, method: payments.method, paymentDate: payments.paymentDate, reference: payments.reference, payerName: payments.payerName }).from(payments).where(eq(payments.studentId, input.studentId)).orderBy(desc(payments.paymentDate)),
      ]);
      return { school: { name: school.name, code: school.code, phone: school.phone, email: school.email, address: school.address, logoUrl: school.logoKey ? `/manus-storage/${school.logoKey}` : null }, student, accounts, payments: paymentRows, balance: accounts.reduce((sum, account) => sum + Number(account.due) - Number(account.paid), 0) };
    }),
    paymentReceipt: protectedProcedure.input(z.object({ paymentId: z.number().int().positive(), studentId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      await assertStudentVisibility(ctx.user.id, ctx.user.role, input.studentId);
      const { db, school } = await getOperatingSchool();
      const [receipt] = await db.select({ paymentId: payments.id, studentId: payments.studentId, receiptNo: payments.receiptNo, amount: payments.amount, method: payments.method, reference: payments.reference, payerName: payments.payerName, paymentDate: payments.paymentDate, providerReference: payments.providerReference, feeName: feeStructures.name, amountDue: studentFeeAccounts.amountDue, amountPaid: studentFeeAccounts.amountPaid, issuedAt: receipts.issuedAt }).from(payments).innerJoin(students, eq(payments.studentId, students.id)).innerJoin(studentFeeAccounts, eq(payments.studentFeeAccountId, studentFeeAccounts.id)).innerJoin(feeStructures, eq(studentFeeAccounts.feeStructureId, feeStructures.id)).leftJoin(receipts, eq(receipts.paymentId, payments.id)).where(and(eq(payments.id, input.paymentId), eq(payments.studentId, input.studentId), eq(students.schoolId, school.id))).limit(1);
      if (!receipt || receipt.studentId !== input.studentId) throw new TRPCError({ code: "NOT_FOUND", message: "Payment receipt not found for this learner." });
      return { school: { name: school.name, code: school.code, phone: school.phone, email: school.email, address: school.address, logoUrl: school.logoKey ? `/manus-storage/${school.logoKey}` : null }, receipt: { ...receipt, balance: Number(receipt.amountDue) - Number(receipt.amountPaid) } };
    }),
    recordDocument: protectedProcedure.input(z.object({ documentType: z.enum(["statement", "receipt"]), studentId: z.number().int().positive(), paymentId: z.number().int().positive().optional(), format: z.enum(["pdf", "excel"]).default("pdf") })).mutation(async ({ ctx, input }) => {
      await assertStudentVisibility(ctx.user.id, ctx.user.role, input.studentId);
      const { db, school } = await getOperatingSchool();
      if (input.documentType === "receipt" && !input.paymentId) throw new TRPCError({ code: "BAD_REQUEST", message: "A payment is required for a receipt." });
      if (input.paymentId) {
        const [payment] = await db.select({ id: payments.id }).from(payments).innerJoin(students, eq(payments.studentId, students.id)).where(and(eq(payments.id, input.paymentId), eq(payments.studentId, input.studentId), eq(students.schoolId, school.id))).limit(1);
        if (!payment) throw new TRPCError({ code: "NOT_FOUND", message: "Payment not found for this learner." });
      }
      await db.insert(reportExports).values({ schoolId: school.id, userId: ctx.user.id, reportType: input.documentType === "statement" ? "learner_statement" : "payment_receipt", format: input.format, filters: { studentId: String(input.studentId), ...(input.paymentId ? { paymentId: String(input.paymentId) } : {}) } });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: `finance.${input.documentType}_generated`, entityType: input.documentType === "statement" ? "studentFeeAccount" : "payment", entityId: input.paymentId ?? input.studentId, metadata: { studentId: input.studentId, paymentId: input.paymentId, format: input.format } });
      return { success: true };
    }),
    collectionSummary: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, financeRoles);
      const { db, school } = await getOperatingSchool();
      const paymentRows = await db.select({ amount: payments.amount, method: payments.method }).from(payments).innerJoin(students, eq(payments.studentId, students.id)).where(eq(students.schoolId, school.id));
      const byMethod = paymentRows.reduce<Record<string, number>>((acc, row) => ({ ...acc, [row.method]: (acc[row.method] ?? 0) + Number(row.amount) }), {});
      return { total: paymentRows.reduce((sum, row) => sum + Number(row.amount), 0), byMethod, payments: paymentRows.length };
    }),
  }),

  timetable: router({
    createSlot: protectedProcedure.input(z.object({ academicYearId: z.number().int().positive(), termId: z.number().int().positive(), classId: z.number().int().positive(), subjectId: z.number().int().positive(), teacherId: z.number().int().positive(), room: z.string().min(1).max(60), dayOfWeek: z.enum(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]), startsAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), endsAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      if (input.endsAt <= input.startsAt) throw new TRPCError({ code: "BAD_REQUEST", message: "The end time must be after the start time." });
      const { db, school } = await getOperatingSchool();
      const sameDay = await db.select().from(timetableSlots).where(and(eq(timetableSlots.schoolId, school.id), eq(timetableSlots.academicYearId, input.academicYearId), eq(timetableSlots.termId, input.termId), eq(timetableSlots.dayOfWeek, input.dayOfWeek)));
      const conflict = sameDay.find(slot => hasTimetableConflict(input, slot));
      if (conflict) throw new TRPCError({ code: "CONFLICT", message: "This timetable slot conflicts with an existing teacher, class, or room booking." });
      await db.insert(timetableSlots).values({ schoolId: school.id, ...input });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "timetable.slot_created", entityType: "timetableSlot", metadata: input });
      return { success: true };
    }),
    list: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      return db.select({ id: timetableSlots.id, day: timetableSlots.dayOfWeek, startsAt: timetableSlots.startsAt, endsAt: timetableSlots.endsAt, room: timetableSlots.room, subject: subjects.name, form: schoolClasses.form, stream: schoolClasses.stream, teacherFirstName: teachers.firstName, teacherLastName: teachers.lastName }).from(timetableSlots).innerJoin(subjects, eq(timetableSlots.subjectId, subjects.id)).innerJoin(schoolClasses, eq(timetableSlots.classId, schoolClasses.id)).innerJoin(teachers, eq(timetableSlots.teacherId, teachers.id)).where(eq(timetableSlots.schoolId, school.id)).orderBy(asc(timetableSlots.dayOfWeek), asc(timetableSlots.startsAt));
    }),
    mine: protectedProcedure.query(async ({ ctx }) => {
      const { db, school } = await getOperatingSchool();
      if (ctx.user.role === "teacher" || ctx.user.role === "class_teacher") {
        const teacher = await getTeacherForUser(ctx.user.id);
        if (!teacher) return [];
        return db.select({ day: timetableSlots.dayOfWeek, startsAt: timetableSlots.startsAt, endsAt: timetableSlots.endsAt, room: timetableSlots.room, subject: subjects.name, form: schoolClasses.form, stream: schoolClasses.stream }).from(timetableSlots).innerJoin(subjects, eq(timetableSlots.subjectId, subjects.id)).innerJoin(schoolClasses, eq(timetableSlots.classId, schoolClasses.id)).where(eq(timetableSlots.teacherId, teacher.id)).orderBy(asc(timetableSlots.dayOfWeek), asc(timetableSlots.startsAt));
      }
      const linked = await getLinkedStudentIds(ctx.user.id, ctx.user.role);
      if (!linked.length) return [];
      const classRows = await db.select({ classId: students.currentClassId }).from(students).where(inArray(students.id, linked));
      const classIds = classRows.map(row => row.classId).filter((id): id is number => id !== null);
      if (!classIds.length) return [];
      return db.select({ day: timetableSlots.dayOfWeek, startsAt: timetableSlots.startsAt, endsAt: timetableSlots.endsAt, room: timetableSlots.room, subject: subjects.name, form: schoolClasses.form, stream: schoolClasses.stream }).from(timetableSlots).innerJoin(subjects, eq(timetableSlots.subjectId, subjects.id)).innerJoin(schoolClasses, eq(timetableSlots.classId, schoolClasses.id)).where(and(eq(timetableSlots.schoolId, school.id), inArray(timetableSlots.classId, classIds))).orderBy(asc(timetableSlots.dayOfWeek), asc(timetableSlots.startsAt));
    }),
  }),

  communication: router({
    announcements: protectedProcedure.query(async ({ ctx }) => announcementFeedForUser(ctx.user.id, ctx.user.role)),
    publishAnnouncement: protectedProcedure.input(z.object({ targetScope: z.enum(["school", "form", "class", "teachers", "parents", "students"]), targetForm: z.enum(["Form 1", "Form 2", "Form 3", "Form 4"]).optional(), targetClassId: z.number().int().positive().optional(), title: z.string().min(3).max(180), body: z.string().min(3).max(5000), expiresAt: z.string().datetime().optional() }).superRefine((value, refinement) => { if (value.targetScope === "form" && !value.targetForm) refinement.addIssue({ code: "custom", path: ["targetForm"], message: "A form target is required." }); if (value.targetScope === "class" && !value.targetClassId) refinement.addIssue({ code: "custom", path: ["targetClassId"], message: "A class target is required." }); })).mutation(async ({ ctx, input }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal"]);
      const { db, school } = await getOperatingSchool();
      await db.insert(announcements).values({ schoolId: school.id, authorUserId: ctx.user.id, ...input, expiresAt: input.expiresAt ? new Date(input.expiresAt) : undefined });
      const [announcement] = await db.select().from(announcements).where(and(eq(announcements.schoolId, school.id), eq(announcements.title, input.title))).orderBy(desc(announcements.id)).limit(1);
      let recipients: number[] = [];
      if (input.targetScope === "school") recipients = (await db.select({ id: users.id }).from(users).where(eq(users.schoolId, school.id))).map(row => row.id);
      else if (input.targetScope === "teachers") recipients = (await db.select({ userId: teachers.userId }).from(teachers).where(and(eq(teachers.schoolId, school.id), sql`${teachers.userId} is not null`))).map(row => row.userId).filter((id): id is number => id !== null);
      else if (input.targetScope === "parents") recipients = (await db.select({ userId: guardians.userId }).from(guardians).where(and(eq(guardians.schoolId, school.id), sql`${guardians.userId} is not null`))).map(row => row.userId).filter((id): id is number => id !== null);
      else {
        const recipientStudents = await db.select({ userId: students.userId }).from(students).leftJoin(schoolClasses, eq(students.currentClassId, schoolClasses.id)).where(and(eq(students.schoolId, school.id), ...(input.targetScope === "class" && input.targetClassId ? [eq(students.currentClassId, input.targetClassId)] : []), ...(input.targetScope === "form" && input.targetForm ? [eq(schoolClasses.form, input.targetForm)] : []), sql`${students.userId} is not null`));
        recipients = recipientStudents.map(row => row.userId).filter((id): id is number => id !== null);
      }
      if (announcement && recipients.length) await db.insert(notifications).values(recipients.map(userId => ({ userId, announcementId: announcement.id, category: "announcements" as const, title: announcement.title, body: announcement.body, link: "/" })));
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "announcement.published", entityType: "announcement", entityId: announcement?.id, metadata: { targetScope: input.targetScope } });
      return announcement;
    }),
    notifications: protectedProcedure.query(async ({ ctx }) => {
      const { db, school } = await getOperatingSchool();
      return db.select().from(notifications).innerJoin(users, eq(notifications.userId, users.id)).where(and(eq(notifications.userId, ctx.user.id), eq(users.schoolId, school.id))).orderBy(desc(notifications.createdAt)).limit(50).then(rows => rows.map(row => row.notifications));
    }),
    inbox: protectedProcedure.query(async ({ ctx }) => {
      const { db, school } = await getOperatingSchool();
      const filter = and(eq(notifications.userId, ctx.user.id), eq(users.id, ctx.user.id), eq(users.schoolId, school.id));
      const [items, unread] = await Promise.all([
        db.select({ id: notifications.id, category: notifications.category, title: notifications.title, body: notifications.body, link: notifications.link, isRead: notifications.isRead, createdAt: notifications.createdAt, announcementId: notifications.announcementId }).from(notifications).innerJoin(users, eq(notifications.userId, users.id)).where(filter).orderBy(desc(notifications.createdAt)).limit(50),
        db.select({ count: sql<number>`count(*)` }).from(notifications).innerJoin(users, eq(notifications.userId, users.id)).where(and(filter, eq(notifications.isRead, false))),
      ]);
      return { items, unreadCount: Number(unread[0]?.count ?? 0) };
    }),
    markNotificationRead: protectedProcedure.input(z.object({ notificationId: z.number().int().positive() })).mutation(async ({ ctx, input }) => {
      const { db, school } = await getOperatingSchool();
      const [account] = await db.select({ id: users.id }).from(users).where(and(eq(users.id, ctx.user.id), eq(users.schoolId, school.id))).limit(1);
      if (!account) throw new TRPCError({ code: "FORBIDDEN", message: "Your school access is unavailable." });
      await db.update(notifications).set({ isRead: true }).where(and(eq(notifications.id, input.notificationId), eq(notifications.userId, ctx.user.id)));
      return { success: true };
    }),
    markAllNotificationsRead: protectedProcedure.mutation(async ({ ctx }) => {
      const { db, school } = await getOperatingSchool();
      const [account] = await db.select({ id: users.id }).from(users).where(and(eq(users.id, ctx.user.id), eq(users.schoolId, school.id))).limit(1);
      if (!account) throw new TRPCError({ code: "FORBIDDEN", message: "Your school access is unavailable." });
      await db.update(notifications).set({ isRead: true }).where(eq(notifications.userId, ctx.user.id));
      return { success: true };
    }),
    clearNotificationCategory: protectedProcedure.input(z.object({ category: notificationCategorySchema })).mutation(async ({ ctx, input }) => {
      const { db, school } = await getOperatingSchool();
      const [account] = await db.select({ id: users.id }).from(users).where(and(eq(users.id, ctx.user.id), eq(users.schoolId, school.id))).limit(1);
      if (!account) throw new TRPCError({ code: "FORBIDDEN", message: "Your school access is unavailable." });
      await db.delete(notifications).where(and(eq(notifications.userId, ctx.user.id), eq(notifications.category, input.category)));
      return { success: true, category: input.category };
    }),
  }),

  search: protectedProcedure.input(z.object({ query: z.string().min(2).max(80) })).query(async ({ ctx, input }) => {
    requireRole(ctx.user, ["super_admin", "principal", "deputy_principal", "teacher", "class_teacher", "bursar"]);
    const { db, school } = await getOperatingSchool();
    const value = `%${input.query.trim()}%`;
    const [studentRows, teacherRows, subjectRows] = await Promise.all([
      db.select({ id: students.id, schoolId: students.schoolId, label: sql<string>`concat(${students.firstName}, ' ', ${students.lastName})`, detail: students.admissionNo }).from(students).where(and(eq(students.schoolId, school.id), or(like(students.firstName, value), like(students.lastName, value), like(students.admissionNo, value)))).limit(8),
      db.select({ id: teachers.id, schoolId: teachers.schoolId, label: sql<string>`concat(${teachers.firstName}, ' ', ${teachers.lastName})`, detail: teachers.employeeNo }).from(teachers).where(and(eq(teachers.schoolId, school.id), or(like(teachers.firstName, value), like(teachers.lastName, value), like(teachers.employeeNo, value)))).limit(8),
      db.select({ id: subjects.id, schoolId: subjects.schoolId, label: subjects.name, detail: subjects.code }).from(subjects).where(and(eq(subjects.schoolId, school.id), or(like(subjects.name, value), like(subjects.code, value)))).limit(8),
    ]);
    return {
      students: studentRows.filter(row => row.schoolId === school.id).map(({ schoolId: _schoolId, ...row }) => row),
      teachers: teacherRows.filter(row => row.schoolId === school.id).map(({ schoolId: _schoolId, ...row }) => row),
      subjects: subjectRows.filter(row => row.schoolId === school.id).map(({ schoolId: _schoolId, ...row }) => row),
    };
  }),

  reports: router({
    sheetOptions: protectedProcedure.query(async ({ ctx }) => {
      requireRole(ctx.user, ["super_admin", "principal", "deputy_principal", "teacher", "class_teacher", "bursar"]);
      const { db, school } = await getOperatingSchool();
      const [classRows, years, learnerRows] = await Promise.all([
        db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(eq(schoolClasses.schoolId, school.id)).orderBy(asc(schoolClasses.form), asc(schoolClasses.stream)),
        db.select({ id: academicYears.id, name: academicYears.name, isActive: academicYears.isActive }).from(academicYears).where(eq(academicYears.schoolId, school.id)).orderBy(desc(academicYears.startsOn)),
        db.select({ currentClassId: students.currentClassId }).from(students).where(and(eq(students.schoolId, school.id), eq(students.status, "active"))),
      ]);
      const termRows = years.length ? await db.select({ id: terms.id, name: terms.name, academicYearId: terms.academicYearId, isActive: terms.isActive }).from(terms).where(inArray(terms.academicYearId, years.map(year => year.id))).orderBy(asc(terms.startsOn)) : [];
      const learnerCounts = new Map<number, number>();
      for (const row of learnerRows) if (row.currentClassId !== null) learnerCounts.set(row.currentClassId, (learnerCounts.get(row.currentClassId) ?? 0) + 1);
      return {
        classes: classRows.map(row => ({ ...row, learners: learnerCounts.get(row.id) ?? 0 })),
        academicYears: years,
        terms: termRows,
      };
    }),
    classResultSheet: protectedProcedure.input(z.object({ classId: z.number().int().positive(), academicYearId: z.number().int().positive(), termId: z.number().int().positive() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, academicRoles);
      const { db, school } = await getOperatingSchool();
      await assertTeacherAssignment(ctx.user.id, ctx.user.role, input.classId);
      const [classRecord] = await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(and(eq(schoolClasses.id, input.classId), eq(schoolClasses.schoolId, school.id))).limit(1);
      if (!classRecord) throw new TRPCError({ code: "NOT_FOUND", message: "Class not found in this school." });
      const [yearRecord] = await db.select({ id: academicYears.id, name: academicYears.name }).from(academicYears).where(and(eq(academicYears.id, input.academicYearId), eq(academicYears.schoolId, school.id))).limit(1);
      if (!yearRecord) throw new TRPCError({ code: "BAD_REQUEST", message: "Select an academic year from this school." });
      const [termRecord] = await db.select({ id: terms.id, name: terms.name }).from(terms).where(and(eq(terms.id, input.termId), eq(terms.academicYearId, input.academicYearId))).limit(1);
      if (!termRecord) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a term from the selected academic year." });
      const learners = await db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo }).from(students).where(and(eq(students.schoolId, school.id), eq(students.currentClassId, input.classId), eq(students.status, "active"))).orderBy(asc(students.lastName), asc(students.firstName), asc(students.admissionNo));
      const cards = learners.length ? await db.select({ studentId: reportCards.studentId, resultSnapshot: reportCards.resultSnapshot }).from(reportCards).where(and(eq(reportCards.schoolId, school.id), eq(reportCards.academicYearId, input.academicYearId), eq(reportCards.termId, input.termId), eq(reportCards.classId, input.classId), inArray(reportCards.studentId, learners.map(learner => learner.id)))) : [];
      const resultsByStudent = new Map<number, typeof cards[number]["resultSnapshot"]>();
      for (const card of cards) resultsByStudent.set(card.studentId, card.resultSnapshot);
      const sheet = buildClassResultSheet(
        learners.map(learner => ({ studentId: learner.id, firstName: learner.firstName, lastName: learner.lastName, admissionNo: learner.admissionNo, results: resultsByStudent.get(learner.id) ?? [] })),
        school.gradeScale ?? DEFAULT_KENYAN_GRADING_SCALE,
      );
      return {
        school: { name: school.name, code: school.code, phone: school.phone, email: school.email, address: school.address, logoUrl: school.logoKey ? `/manus-storage/${school.logoKey}` : null },
        class: classRecord,
        academicYear: yearRecord.name,
        term: termRecord.name,
        ...sheet,
      };
    }),
    feeStatementSheet: protectedProcedure.input(z.object({ classId: z.number().int().positive(), termId: z.number().int().positive().nullish() })).query(async ({ ctx, input }) => {
      requireRole(ctx.user, financeRoles);
      const { db, school } = await getOperatingSchool();
      const [classRecord] = await db.select({ id: schoolClasses.id, form: schoolClasses.form, stream: schoolClasses.stream }).from(schoolClasses).where(and(eq(schoolClasses.id, input.classId), eq(schoolClasses.schoolId, school.id))).limit(1);
      if (!classRecord) throw new TRPCError({ code: "NOT_FOUND", message: "Class not found in this school." });
      let termRecord: { id: number; name: string } | undefined;
      if (input.termId) {
        [termRecord] = await db.select({ id: terms.id, name: terms.name }).from(terms).innerJoin(academicYears, eq(terms.academicYearId, academicYears.id)).where(and(eq(terms.id, input.termId), eq(academicYears.schoolId, school.id))).limit(1);
        if (!termRecord) throw new TRPCError({ code: "BAD_REQUEST", message: "Select a term that belongs to this school." });
      }
      const learners = await db.select({ id: students.id, firstName: students.firstName, lastName: students.lastName, admissionNo: students.admissionNo }).from(students).where(and(eq(students.schoolId, school.id), eq(students.currentClassId, input.classId), eq(students.status, "active"))).orderBy(asc(students.lastName), asc(students.firstName), asc(students.admissionNo));
      const learnerIds = learners.map(learner => learner.id);
      const [chargeRows, paymentRows] = learnerIds.length ? await Promise.all([
        db.select({ studentId: studentFeeAccounts.studentId, feeName: feeStructures.name, termId: feeStructures.termId, due: studentFeeAccounts.amountDue, paid: studentFeeAccounts.amountPaid, status: studentFeeAccounts.status, dueDate: studentFeeAccounts.dueDate }).from(studentFeeAccounts).innerJoin(feeStructures, eq(studentFeeAccounts.feeStructureId, feeStructures.id)).where(and(eq(feeStructures.schoolId, school.id), inArray(studentFeeAccounts.studentId, learnerIds), ...(input.termId ? [eq(feeStructures.termId, input.termId)] : []))),
        db.select({ studentId: payments.studentId, receiptNo: payments.receiptNo, amount: payments.amount, method: payments.method, paymentDate: payments.paymentDate }).from(payments).innerJoin(students, eq(payments.studentId, students.id)).innerJoin(studentFeeAccounts, eq(payments.studentFeeAccountId, studentFeeAccounts.id)).innerJoin(feeStructures, eq(studentFeeAccounts.feeStructureId, feeStructures.id)).where(and(eq(students.schoolId, school.id), eq(feeStructures.schoolId, school.id), inArray(payments.studentId, learnerIds), ...(input.termId ? [eq(feeStructures.termId, input.termId)] : []))).orderBy(desc(payments.paymentDate)),
      ]) : [[], []];
      const chargesByStudent = new Map<number, Array<{ feeName: string; termId: number | null; due: number; paid: number; status: string; dueDate: string | null }>>();
      for (const row of chargeRows) {
        const list = chargesByStudent.get(row.studentId) ?? [];
        list.push({ feeName: row.feeName, termId: row.termId ?? null, due: Number(row.due), paid: Number(row.paid), status: row.status, dueDate: row.dueDate ? new Date(row.dueDate).toISOString().slice(0, 10) : null });
        chargesByStudent.set(row.studentId, list);
      }
      const paymentsByStudent = new Map<number, Array<{ receiptNo: string; amount: number; method: string; paymentDate: string }>>();
      for (const row of paymentRows) {
        const list = paymentsByStudent.get(row.studentId) ?? [];
        list.push({ receiptNo: row.receiptNo, amount: Number(row.amount), method: row.method, paymentDate: new Date(row.paymentDate).toISOString().slice(0, 10) });
        paymentsByStudent.set(row.studentId, list);
      }
      const sheet = buildFeeStatementSheet(learners.map(learner => ({ studentId: learner.id, firstName: learner.firstName, lastName: learner.lastName, admissionNo: learner.admissionNo, charges: chargesByStudent.get(learner.id) ?? [], payments: paymentsByStudent.get(learner.id) ?? [] })), { termId: input.termId ?? null });
      return {
        school: { name: school.name, code: school.code, phone: school.phone, email: school.email, address: school.address, logoUrl: school.logoKey ? `/manus-storage/${school.logoKey}` : null },
        class: classRecord,
        term: termRecord ?? null,
        ...sheet,
      };
    }),
    recordExport: protectedProcedure.input(z.object({ reportType: z.string().min(2).max(100), format: z.enum(["pdf", "excel"]), filters: z.record(z.string(), z.string()).optional() })).mutation(async ({ ctx, input }) => {
      const { db, school } = await getOperatingSchool();
      await db.insert(reportExports).values({ schoolId: school.id, userId: ctx.user.id, reportType: input.reportType, format: input.format, filters: input.filters ?? {} });
      await writeAuditLog({ schoolId: school.id, actorUserId: ctx.user.id, action: "report.exported", entityType: "reportExport", metadata: { reportType: input.reportType, format: input.format } });
      return { success: true };
    }),
  }),

  audit: protectedProcedure.input(z.object({ limit: z.number().int().min(1).max(200).default(50) }).optional()).query(async ({ ctx, input }) => {
    requireRole(ctx.user, ["super_admin", "principal"]);
    const { db, school } = await getOperatingSchool();
    return db.select({ id: auditLogs.id, action: auditLogs.action, entityType: auditLogs.entityType, entityId: auditLogs.entityId, metadata: auditLogs.metadata, createdAt: auditLogs.createdAt, actorName: sql<string>`coalesce(${sql.raw("users.name")}, 'System')` }).from(auditLogs).leftJoin(sql.raw("users"), sql.raw("auditLogs.actorUserId = users.id")).where(eq(auditLogs.schoolId, school.id)).orderBy(desc(auditLogs.createdAt)).limit(input?.limit ?? 50);
  }),
});
