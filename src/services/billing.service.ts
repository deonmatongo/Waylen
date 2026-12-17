/**
 * Invoicing and payments (PRD §5.2, §5.4, §8.1). Phase 2.
 *
 * Two money rules hold throughout:
 *   • amounts are integer minor units, never floats;
 *   • invoice numbers are sequential and gap-free, so the sequence is
 *     allocated inside the same transaction as the insert.
 */
import type { InvoiceStatus, PaymentMethod, Prisma } from '@prisma/client';
import { DEFAULT_CURRENCY } from '../config/packages.js';
import { prisma } from '../config/database.js';
import { logger } from '../config/logger.js';
import { formatMoney } from '../utils/format.js';
import { invoiceNumber } from '../utils/reference.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { notificationService } from './notification.service.js';
import { auditService } from './audit.service.js';
import { storageService } from './storage.service.js';
import { computeGatewayLedgerUpdate, type GatewayOutcome } from './payments/ledger.js';
import { refundGatewayPayment } from './payments/gateway.service.js';
import { ACTIVE_CHECKOUT_WINDOW_MS, RefundOutcomeUnknownError } from './payments/types.js';

/** An overdue-reminder claim: the stamp we wrote and the value it replaced. */
export interface ReminderClaim {
  invoiceId: string;
  previous: Date | null;
  stamp: Date;
}

export interface LineItemInput {
  description: string;
  quantity: number;
  unitPriceMinor: number;
  category?: string;
}

/**
 * The settle-math shared by every path that applies a successful payment to
 * an invoice — manual reconciliation and confirming a student-submitted
 * proof of payment both need the same paidMinor/status transition.
 */
function computeInvoiceSettlement(
  invoice: { totalMinor: number; paidMinor: number },
  amountMinor: number,
): { paidMinor: number; settled: boolean } {
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw new ValidationError('Enter a valid payment amount.');
  }

  const paidMinor = invoice.paidMinor + amountMinor;
  if (paidMinor > invoice.totalMinor) {
    throw new ValidationError('That payment exceeds the outstanding balance on this invoice.');
  }

  return { paidMinor, settled: paidMinor >= invoice.totalMinor };
}

/** Receipt number for one payment: the invoice number plus a short, stable suffix of the payment id. */
export function receiptNumber(invoiceNumberValue: string, paymentId: string): string {
  return `RCT-${invoiceNumberValue}-${paymentId.slice(-6).toUpperCase()}`;
}

/** failureReason stamped on a gateway checkout nobody completed — see expireStalePendingPayments. */
const ABANDONED_REASON = 'Checkout abandoned — expired without a gateway confirmation.';
const INVOICE_NUMBER_ATTEMPTS = 3;
/**
 * How long the "opening a checkout" lease on an invoice lasts. It only has
 * to cover the gateway call plus the Payment insert; it is released as soon
 * as those finish, and expires on its own if the process dies mid-way.
 */
const CHECKOUT_CLAIM_MS = 2 * 60 * 1000;
/** Bounded retries for the optimistic compare-and-set on Payment.refundedMinor. */
const REFUND_CAS_ATTEMPTS = 3;
/** Dispute states after which the gateway sends no further updates. */
const TERMINAL_DISPUTE_STATUSES = new Set(['won', 'lost', 'warning_closed', 'prevented']);
const POLICY_NUMBER_PATTERN = /WYL-INS-[A-Z0-9]{6}/;

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

/** Highest sequence already issued this year — not a count, so deleted/skipped rows cannot cause a clash. */
async function lastInvoiceSequence(tx: Prisma.TransactionClient, year: number): Promise<number> {
  const prefix = `INV-${year}-`;
  const last = await tx.invoice.findFirst({
    where: { number: { startsWith: prefix } },
    orderBy: { number: 'desc' },
    select: { number: true },
  });
  const sequence = last ? Number.parseInt(last.number.slice(prefix.length), 10) : 0;
  return Number.isFinite(sequence) ? sequence : 0;
}

/**
 * Insurance is sold as an invoice (category INSURANCE) whose description
 * carries the policy number; the policy sits PENDING until that invoice is
 * PAID and is cancelled again if the payment is refunded. Failures here are
 * logged, never thrown — they must not fail a webhook or the money movement
 * that has already happened.
 */
async function syncInsuranceForInvoice(invoiceId: string, to: 'ACTIVE' | 'CANCELLED'): Promise<void> {
  try {
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        description: true,
        studentProfileId: true,
        lineItems: { select: { category: true } },
      },
    });
    if (!invoice || !invoice.lineItems.some((item) => item.category === 'INSURANCE')) return;
    const policyNumber = invoice.description?.match(POLICY_NUMBER_PATTERN)?.[0];
    if (!policyNumber) return;

    const result = await prisma.insurancePolicy.updateMany({
      where: {
        policyNumber,
        studentProfileId: invoice.studentProfileId,
        status: to === 'ACTIVE' ? 'PENDING' : { in: ['PENDING', 'ACTIVE'] },
      },
      data: { status: to },
    });
    if (result.count === 0) return;

    await auditService.record({
      actorId: null,
      action: 'UPDATE',
      entity: 'InsurancePolicy',
      entityId: policyNumber,
      studentProfileId: invoice.studentProfileId,
      changes: { status: { to }, invoiceId },
    });
    logger.info({ invoiceId, policyNumber, to }, 'Insurance policy status synced from invoice');
  } catch (err) {
    logger.error({ err, invoiceId }, 'Failed to sync insurance policy with invoice payment');
  }
}

/** Tells every active admin about a money event that needs a human. Never throws. */
async function notifyStaff(details: { invoiceId: string; title: string; body: string }): Promise<void> {
  try {
    const staff = await prisma.user.findMany({
      where: { role: { in: ['ADMIN_STAFF', 'SUPER_ADMIN'] }, status: 'ACTIVE' },
      select: { id: true },
    });
    await Promise.allSettled(
      staff.map((member) =>
        notificationService.dispatch({
          userId: member.id,
          event: 'payment.received',
          title: details.title,
          body: details.body,
          actionUrl: `/admin/invoices/${details.invoiceId}`,
        }),
      ),
    );
  } catch (err) {
    logger.error({ err, invoiceId: details.invoiceId }, 'Failed to notify staff');
  }
}

/**
 * Runs audit/notification work that follows an already-committed money
 * change. A throw here must not fail the webhook: the gateway's retry would
 * find the change applied and do nothing, so the alert would be lost
 * anyway — log loudly instead.
 */
async function afterCommit(label: string, context: Record<string, unknown>, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger.error({ err, ...context }, `Post-commit ${label} failed — money change already applied`);
  }
}

/** An overpay is money we cannot silently absorb — tell every active admin. */
async function notifyStaffOfOverpayment(details: {
  invoiceNumber: string;
  invoiceId: string;
  overpaidMinor: number;
  currency: string;
}): Promise<void> {
  await notifyStaff({
    invoiceId: details.invoiceId,
    title: `Overpayment on invoice ${details.invoiceNumber}`,
    body: `A gateway payment exceeded the invoice total by ${details.overpaidMinor} minor units (${details.currency}). Review and refund the excess.`,
  });
}

type RecomputableInvoiceStatus = Extract<InvoiceStatus, 'SENT' | 'PARTIALLY_PAID' | 'PAID' | 'OVERDUE' | 'REFUNDED'>;
const RECOMPUTABLE_STATUSES: InvoiceStatus[] = ['SENT', 'PARTIALLY_PAID', 'PAID', 'OVERDUE', 'REFUNDED'];

/**
 * Pure status rule for an issued invoice given what still stands against it.
 * `anyRefund` separates "nothing paid yet" (SENT/OVERDUE) from "everything
 * paid was given back" (REFUNDED). It must count VOLUNTARY refunds only: a
 * lost chargeback reverses the payment but the debt is still owed, so the
 * invoice has to stay payable and inside markOverdue's net (SENT/OVERDUE),
 * not drop into the terminal REFUNDED state.
 */
export function deriveInvoiceStatus(input: {
  totalMinor: number;
  stillPaidMinor: number;
  anyRefund: boolean;
  pastDue: boolean;
}): { paidMinor: number; status: RecomputableInvoiceStatus } {
  const paidMinor = Math.min(input.totalMinor, Math.max(0, input.stillPaidMinor));
  if (paidMinor >= input.totalMinor) return { paidMinor, status: 'PAID' };
  if (paidMinor === 0 && input.anyRefund) return { paidMinor, status: 'REFUNDED' };
  if (input.pastDue) return { paidMinor, status: 'OVERDUE' };
  return { paidMinor, status: paidMinor === 0 ? 'SENT' : 'PARTIALLY_PAID' };
}

/**
 * Recomputes an invoice's paidMinor/status from its payments, net of
 * refunds and chargebacks. Idempotent and derived only from Payment rows,
 * so it is the self-healing step every refund path ends with — including a
 * refund whose process died between the gateway call and the invoice
 * update. DRAFT/VOID invoices are never touched. Writes only on a change.
 */
async function recomputeInvoiceBalance(
  tx: Prisma.TransactionClient,
  invoiceId: string,
): Promise<{ paidMinor: number; status: InvoiceStatus; changed: boolean }> {
  const invoice = await tx.invoice.findUniqueOrThrow({
    where: { id: invoiceId },
    select: { totalMinor: true, paidMinor: true, status: true, dueAt: true },
  });
  if (!RECOMPUTABLE_STATUSES.includes(invoice.status)) {
    return { paidMinor: invoice.paidMinor, status: invoice.status, changed: false };
  }

  // What still stands: successful payments net of anything refunded from them.
  const remaining = await tx.payment.aggregate({
    where: { invoiceId, status: 'SUCCEEDED' },
    _sum: { amountMinor: true, refundedMinor: true },
  });
  // Voluntary refunds = refundedMinor minus the chargeback part of it.
  const reversed = await tx.payment.aggregate({
    where: { invoiceId, status: { in: ['SUCCEEDED', 'REFUNDED'] } },
    _sum: { refundedMinor: true, chargebackMinor: true },
  });
  // REFUNDED rows from before refundedMinor existed carry 0 in both columns.
  const legacyRefunded = await tx.payment.count({
    where: { invoiceId, status: 'REFUNDED', refundedMinor: 0, chargebackMinor: 0 },
  });
  const voluntaryRefundedMinor = (reversed._sum.refundedMinor ?? 0) - (reversed._sum.chargebackMinor ?? 0);
  const { paidMinor, status } = deriveInvoiceStatus({
    totalMinor: invoice.totalMinor,
    stillPaidMinor: (remaining._sum.amountMinor ?? 0) - (remaining._sum.refundedMinor ?? 0),
    anyRefund: voluntaryRefundedMinor > 0 || legacyRefunded > 0,
    pastDue: invoice.dueAt !== null && invoice.dueAt < new Date(),
  });

  const changed = paidMinor !== invoice.paidMinor || status !== invoice.status;
  if (changed) {
    await tx.invoice.update({
      where: { id: invoiceId },
      data: { paidMinor, status, ...(status === 'PAID' ? {} : { paidAt: null }) },
    });
  }
  return { paidMinor, status, changed };
}

export const billingService = {
  async createInvoice(input: {
    studentProfileId: string;
    lineItems: LineItemInput[];
    currency?: string;
    description?: string;
    dueAt?: Date;
    taxMinor?: number;
  }) {
    if (input.lineItems.length === 0) {
      throw new ValidationError('An invoice needs at least one line item.');
    }
    if (input.lineItems.some((i) => i.unitPriceMinor < 0 || i.quantity < 1)) {
      throw new ValidationError('Line item quantities and prices must be positive.');
    }

    const subtotalMinor = input.lineItems.reduce(
      (sum, item) => sum + item.unitPriceMinor * item.quantity,
      0,
    );
    const taxMinor = input.taxMinor ?? 0;

    const create = () =>
      prisma.$transaction(async (tx) => {
        const year = new Date().getFullYear();
        // Sequence is derived inside the transaction; the unique index on
        // `number` is the real guard, so a concurrent allocator that wins
        // the race surfaces as P2002 and is retried below.
        const sequence = (await lastInvoiceSequence(tx, year)) + 1;

        return tx.invoice.create({
          data: {
            number: invoiceNumber(year, sequence),
            studentProfileId: input.studentProfileId,
            status: 'DRAFT',
            currency: input.currency ?? DEFAULT_CURRENCY,
            subtotalMinor,
            taxMinor,
            totalMinor: subtotalMinor + taxMinor,
            description: input.description ?? null,
            dueAt: input.dueAt ?? null,
            lineItems: {
              create: input.lineItems.map((item) => ({
                description: item.description,
                quantity: item.quantity,
                unitPriceMinor: item.unitPriceMinor,
                totalMinor: item.unitPriceMinor * item.quantity,
                category: item.category ?? null,
              })),
            },
          },
          include: { lineItems: true },
        });
      });

    for (let attempt = 1; ; attempt++) {
      try {
        return await create();
      } catch (err) {
        if (!isUniqueViolation(err) || attempt >= INVOICE_NUMBER_ATTEMPTS) throw err;
        logger.warn({ attempt }, 'Invoice number collision — retrying allocation');
      }
    }
  },

  /**
   * Records a payment reconciled by hand — bank transfer, SWIFT, Revolut and
   * cash never arrive through a gateway webhook (PRD §8.1).
   */
  async recordManualPayment(input: {
    invoiceId: string;
    recordedById: string;
    method: PaymentMethod;
    amountMinor: number;
    manualReference?: string;
  }) {
    const invoice = await prisma.invoice.findUnique({
      where: { id: input.invoiceId },
      select: {
        id: true,
        totalMinor: true,
        paidMinor: true,
        currency: true,
        studentProfileId: true,
        studentProfile: { select: { userId: true } },
      },
    });
    if (!invoice) throw new NotFoundError('That invoice could not be found.');

    const { paidMinor, settled } = computeInvoiceSettlement(invoice, input.amountMinor);

    await prisma.$transaction([
      prisma.payment.create({
        data: {
          invoiceId: invoice.id,
          method: input.method,
          status: 'SUCCEEDED',
          amountMinor: input.amountMinor,
          currency: invoice.currency,
          manualReference: input.manualReference ?? null,
          recordedById: input.recordedById,
          paidAt: new Date(),
        },
      }),
      prisma.invoice.update({
        where: { id: invoice.id },
        data: {
          paidMinor,
          status: settled ? 'PAID' : 'PARTIALLY_PAID',
          ...(settled ? { paidAt: new Date() } : {}),
        },
      }),
    ]);

    await auditService.record({
      actorId: input.recordedById,
      action: 'CREATE',
      entity: 'Payment',
      entityId: invoice.id,
      studentProfileId: invoice.studentProfileId,
      changes: { amountMinor: input.amountMinor, method: input.method },
    });

    if (settled) await syncInsuranceForInvoice(invoice.id, 'ACTIVE');

    await notificationService.dispatch({
      userId: invoice.studentProfile.userId,
      event: 'payment.received',
      title: settled ? 'Your invoice is paid in full' : 'We have received your payment',
      actionUrl: `/portal/invoices/${invoice.id}`,
      emailTemplate: 'payment-received',
      emailData: { amountMinor: input.amountMinor, currency: invoice.currency },
    });

    logger.info({ invoiceId: invoice.id, settled }, 'Manual payment recorded');
  },

  async listForStudent(studentProfileId: string) {
    return prisma.invoice.findMany({
      where: { studentProfileId, status: { not: 'DRAFT' } },
      include: { lineItems: true, payments: { orderBy: { createdAt: 'desc' } } },
      orderBy: { createdAt: 'desc' },
    });
  },

  /**
   * One page of a student's invoices (newest first) plus the open balance
   * across ALL their invoices, per currency — a page-local sum would
   * under-report once the list spans more than one page.
   */
  async listPageForStudent(studentProfileId: string, options: { page?: number; perPage?: number } = {}) {
    const perPage = Math.min(100, Math.max(1, options.perPage ?? 20));
    const where: Prisma.InvoiceWhereInput = { studentProfileId, status: { not: 'DRAFT' } };
    const total = await prisma.invoice.count({ where });
    const totalPages = Math.max(1, Math.ceil(total / perPage));
    const page = Math.min(totalPages, Math.max(1, Math.floor(options.page ?? 1) || 1));

    const [items, open] = await Promise.all([
      prisma.invoice.findMany({
        where,
        include: { lineItems: true, payments: { orderBy: { createdAt: 'desc' } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      prisma.invoice.findMany({
        where: { studentProfileId, status: { in: ['SENT', 'PARTIALLY_PAID', 'OVERDUE'] } },
        select: {
          id: true,
          number: true,
          totalMinor: true,
          paidMinor: true,
          currency: true,
          status: true,
          dueAt: true,
        },
      }),
    ]);

    // Earliest due date across ALL open invoices, not just this page.
    const nextDue =
      open
        .filter((invoice) => invoice.dueAt && invoice.totalMinor > invoice.paidMinor)
        .sort((a, b) => (a.dueAt?.getTime() ?? 0) - (b.dueAt?.getTime() ?? 0))[0] ?? null;

    const byCurrency = new Map<string, number>();
    for (const invoice of open) {
      byCurrency.set(
        invoice.currency,
        (byCurrency.get(invoice.currency) ?? 0) + (invoice.totalMinor - invoice.paidMinor),
      );
    }

    return {
      items,
      total,
      page,
      perPage,
      totalPages,
      outstanding: [...byCurrency].map(([currency, amountMinor]) => ({ currency, amountMinor })),
      overdueCount: open.filter((invoice) => invoice.status === 'OVERDUE').length,
      nextDue,
    };
  },

  async findForStudent(invoiceId: string, studentProfileId: string) {
    const invoice = await prisma.invoice.findFirst({
      where: { id: invoiceId, studentProfileId, status: { not: 'DRAFT' } },
      include: { lineItems: true, payments: { orderBy: { createdAt: 'desc' } } },
    });
    if (!invoice) throw new NotFoundError('That invoice could not be found.');
    return invoice;
  },

  /**
   * A single confirmed payment for its owner's receipt. Ownership is part of
   * the query (payment -> invoice -> student), so another student's payment
   * id is indistinguishable from a missing one.
   */
  async findReceiptForStudent(invoiceId: string, paymentId: string, studentProfileId: string) {
    const invoice = await prisma.invoice.findFirst({
      where: { id: invoiceId, studentProfileId, status: { not: 'DRAFT' } },
      include: { payments: { where: { status: 'SUCCEEDED' }, orderBy: { createdAt: 'asc' } } },
    });
    const payment = invoice?.payments.find((p) => p.id === paymentId);
    if (!invoice || !payment) throw new NotFoundError('That receipt could not be found.');

    // Balance as it stood once this payment landed: everything confirmed up to and including it.
    const index = invoice.payments.findIndex((p) => p.id === paymentId);
    const paidToDate = invoice.payments
      .slice(0, index + 1)
      .reduce((sum, p) => sum + p.amountMinor - p.refundedMinor, 0);

    return {
      invoice,
      payment,
      receiptNumber: receiptNumber(invoice.number, payment.id),
      balanceAfterMinor: Math.max(0, invoice.totalMinor - paidToDate),
    };
  },

  async findById(invoiceId: string) {
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        lineItems: true,
        payments: { orderBy: { createdAt: 'desc' } },
        studentProfile: {
          select: { id: true, reference: true, user: { select: { fullName: true, email: true } } },
        },
      },
    });
    if (!invoice) throw new NotFoundError('That invoice could not be found.');
    return invoice;
  },

  /** One page (25 by default) of invoices for staff, newest first, with the total for pagination. */
  async listForStaff(filters: { status?: InvoiceStatus; page?: number; perPage?: number } = {}) {
    const where: Prisma.InvoiceWhereInput = filters.status ? { status: filters.status } : {};
    const perPage = Math.min(100, Math.max(1, filters.perPage ?? 25));
    const total = await prisma.invoice.count({ where });
    const totalPages = Math.max(1, Math.ceil(total / perPage));
    const page = Math.min(totalPages, Math.max(1, Math.floor(filters.page ?? 1) || 1));

    const items = await prisma.invoice.findMany({
      where,
      select: {
        id: true,
        number: true,
        status: true,
        currency: true,
        totalMinor: true,
        paidMinor: true,
        issuedAt: true,
        dueAt: true,
        studentProfile: {
          select: { id: true, reference: true, user: { select: { fullName: true } } },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * perPage,
      take: perPage,
    });
    return { items, total, page, perPage, totalPages };
  },

  async voidInvoice(invoiceId: string, actorId: string) {
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: { paidMinor: true, studentProfileId: true },
    });
    if (!invoice) throw new NotFoundError('That invoice could not be found.');
    if (invoice.paidMinor > 0) {
      // Voiding a part-paid invoice would orphan the payment record.
      throw new ValidationError('This invoice has payments against it and must be refunded, not voided.');
    }

    await prisma.invoice.update({ where: { id: invoiceId }, data: { status: 'VOID' } });

    await auditService.record({
      actorId,
      action: 'UPDATE',
      entity: 'Invoice',
      entityId: invoiceId,
      studentProfileId: invoice.studentProfileId,
      changes: { status: { to: 'VOID' } },
    });
  },

  /** Flags invoices past their due date, for the nightly reminder job. */
  async markOverdue(): Promise<number> {
    const result = await prisma.invoice.updateMany({
      where: {
        status: { in: ['SENT', 'PARTIALLY_PAID'] },
        dueAt: { lt: new Date() },
      },
      data: { status: 'OVERDUE' },
    });
    return result.count;
  },

  /**
   * Student-submitted claim of a bank transfer/SWIFT/Revolut/cash payment,
   * with a receipt attached. Lands as PENDING — it does not touch the
   * invoice balance until staff confirm it (PRD §8.1).
   */
  async submitProofOfPayment(input: {
    invoiceId: string;
    studentProfileId: string;
    method: PaymentMethod;
    amountMinor: number;
    manualReference?: string;
    storageKey: string;
    receiptChecksum: string;
  }) {
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new ValidationError('Enter how much you paid.');
    }

    const invoice = await prisma.invoice.findFirst({
      where: { id: input.invoiceId, studentProfileId: input.studentProfileId },
      select: { id: true, status: true, currency: true },
    });
    if (!invoice) throw new NotFoundError('That invoice could not be found.');
    if (!['SENT', 'PARTIALLY_PAID', 'OVERDUE'].includes(invoice.status)) {
      throw new ValidationError('This invoice is not open for payment.');
    }

    const payment = await prisma.payment.create({
      data: {
        invoiceId: invoice.id,
        method: input.method,
        status: 'PENDING',
        amountMinor: input.amountMinor,
        currency: invoice.currency,
        manualReference: input.manualReference ?? null,
        receiptPath: input.storageKey,
        receiptChecksum: input.receiptChecksum,
      },
    });

    logger.info({ invoiceId: invoice.id, paymentId: payment.id }, 'Proof of payment submitted');
    return payment;
  },

  /**
   * Opens a Payment row the moment a gateway checkout session is created.
   * The webhook that eventually arrives — success or failure, possibly more
   * than once — is matched back to it by `providerReference` (PRD §8.1,
   * phase 3).
   */
  async createPendingGatewayPayment(input: {
    invoiceId: string;
    method: PaymentMethod;
    provider: string;
    providerReference: string;
    amountMinor: number;
    currency: string;
  }) {
    return prisma.payment.create({
      data: {
        invoiceId: input.invoiceId,
        method: input.method,
        status: 'PENDING',
        amountMinor: input.amountMinor,
        currency: input.currency,
        provider: input.provider,
        providerReference: input.providerReference,
      },
    });
  },

  /** The staff queue of submitted payments awaiting confirmation. */
  async listPendingPayments(options: { counsellorId?: string } = {}) {
    return prisma.payment.findMany({
      where: {
        status: 'PENDING',
        // Gateway checkouts settle themselves via webhook (or expire) —
        // only proof-of-payment rows (no provider) await staff review.
        provider: null,
        ...(options.counsellorId
          ? { invoice: { studentProfile: { assignedCounsellorId: options.counsellorId } } }
          : {}),
      },
      select: {
        id: true,
        method: true,
        amountMinor: true,
        currency: true,
        manualReference: true,
        createdAt: true,
        invoice: {
          select: {
            id: true,
            number: true,
            studentProfile: {
              select: { id: true, reference: true, user: { select: { fullName: true } } },
            },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
  },

  /**
   * Decrypts the receipt attached to a submitted payment. Access must
   * already have been checked by the caller via `assertCanAccessStudent`.
   */
  async retrieveProofOfPayment(paymentId: string): Promise<Buffer> {
    const payment = await prisma.payment.findUnique({
      where: { id: paymentId },
      select: { receiptPath: true, receiptChecksum: true },
    });
    if (!payment?.receiptPath) throw new NotFoundError('That receipt could not be found.');

    return storageService.retrieve(payment.receiptPath, payment.receiptChecksum);
  },

  /** Staff confirms a submitted payment — settles the invoice (PRD §8.1). */
  async confirmPendingPayment(input: { paymentId: string; recordedById: string }) {
    const payment = await prisma.payment.findUnique({
      where: { id: input.paymentId },
      select: {
        id: true,
        status: true,
        amountMinor: true,
        invoice: {
          select: {
            id: true,
            totalMinor: true,
            paidMinor: true,
            currency: true,
            studentProfileId: true,
            studentProfile: { select: { userId: true } },
          },
        },
      },
    });
    if (!payment) throw new NotFoundError('That payment could not be found.');
    if (payment.status !== 'PENDING') {
      throw new ValidationError('That payment has already been reviewed.');
    }

    // The PENDING -> SUCCEEDED claim and the invoice increment share one
    // transaction: `updateMany` with a status guard is an atomic
    // compare-and-set, so two concurrent confirmations cannot both apply
    // `paidMinor`. The invoice is re-read inside the transaction for the same
    // reason — the read above may be stale by now.
    const { settled } = await prisma.$transaction(async (tx) => {
      const claimed = await tx.payment.updateMany({
        where: { id: payment.id, status: 'PENDING' },
        data: { status: 'SUCCEEDED', recordedById: input.recordedById, paidAt: new Date() },
      });
      if (claimed.count !== 1) {
        throw new ValidationError('That payment has already been reviewed.');
      }

      const invoice = await tx.invoice.findUniqueOrThrow({
        where: { id: payment.invoice.id },
        select: { totalMinor: true, paidMinor: true },
      });
      const result = computeInvoiceSettlement(invoice, payment.amountMinor);
      await tx.invoice.update({
        where: { id: payment.invoice.id },
        data: {
          paidMinor: result.paidMinor,
          status: result.settled ? 'PAID' : 'PARTIALLY_PAID',
          ...(result.settled ? { paidAt: new Date() } : {}),
        },
      });
      return result;
    });

    await auditService.record({
      actorId: input.recordedById,
      action: 'UPDATE',
      entity: 'Payment',
      entityId: payment.id,
      studentProfileId: payment.invoice.studentProfileId,
      changes: { status: { from: 'PENDING', to: 'SUCCEEDED' } },
    });

    await notificationService.dispatch({
      userId: payment.invoice.studentProfile.userId,
      event: 'payment.received',
      title: settled ? 'Your invoice is paid in full' : 'We have received your payment',
      actionUrl: `/portal/invoices/${payment.invoice.id}`,
      emailTemplate: 'payment-received',
      emailData: { amountMinor: payment.amountMinor, currency: payment.invoice.currency },
    });

    if (settled) await syncInsuranceForInvoice(payment.invoice.id, 'ACTIVE');

    logger.info({ paymentId: payment.id, settled }, 'Pending payment confirmed');
  },

  /** Staff rejects a submitted payment — the invoice balance is untouched. */
  async rejectPendingPayment(input: { paymentId: string; recordedById: string; reason: string }) {
    const payment = await prisma.payment.findUnique({
      where: { id: input.paymentId },
      select: {
        id: true,
        status: true,
        invoice: {
          select: { id: true, studentProfileId: true, studentProfile: { select: { userId: true } } },
        },
      },
    });
    if (!payment) throw new NotFoundError('That payment could not be found.');
    if (payment.status !== 'PENDING') {
      throw new ValidationError('That payment has already been reviewed.');
    }

    await prisma.payment.update({
      where: { id: payment.id },
      data: { status: 'FAILED', failureReason: input.reason, recordedById: input.recordedById },
    });

    await auditService.record({
      actorId: input.recordedById,
      action: 'UPDATE',
      entity: 'Payment',
      entityId: payment.id,
      studentProfileId: payment.invoice.studentProfileId,
      changes: { status: { from: 'PENDING', to: 'FAILED' }, reason: input.reason },
    });

    await notificationService.dispatch({
      userId: payment.invoice.studentProfile.userId,
      event: 'payment.proof_rejected',
      title: 'We could not confirm your payment',
      body: input.reason,
      actionUrl: `/portal/invoices/${payment.invoice.id}`,
      emailTemplate: 'payment-proof-rejected',
      emailData: { reason: input.reason },
    });

    logger.info({ paymentId: payment.id }, 'Pending payment rejected');
  },

  /**
   * Applies a verified gateway webhook outcome to the Payment it matches by
   * `providerReference`, and on success settles the invoice (PRD §8.1,
   * phase 2). Idempotent: `computeGatewayLedgerUpdate` refuses to re-apply a
   * Payment that has already left PENDING, so a replayed webhook is a no-op
   * rather than a double credit or a second notification.
   */
  async applyGatewayPaymentOutcome(input: {
    providerReference: string;
    outcome: GatewayOutcome;
    /**
     * What the gateway says was charged (minor units + ISO currency). When
     * given, a SUCCEEDED outcome is refused — and the payment flagged for
     * review — unless it matches the Payment row exactly.
     */
    gatewayReported?: { amountMinor: number; currency: string };
    /** Invoice id the gateway echoed back from checkout metadata, if any. */
    invoiceIdHint?: string;
  }) {
    const payment = await prisma.payment.findUnique({
      where: { providerReference: input.providerReference },
      select: {
        id: true,
        status: true,
        amountMinor: true,
        currency: true,
        failureReason: true,
        invoice: {
          select: {
            id: true,
            number: true,
            totalMinor: true,
            paidMinor: true,
            currency: true,
            studentProfileId: true,
            studentProfile: { select: { userId: true } },
          },
        },
      },
    });

    if (!payment) {
      if (input.outcome === 'SUCCEEDED' && input.invoiceIdHint) {
        await this.reportOrphanGatewayPayment({ ...input, invoiceId: input.invoiceIdHint });
        return { applied: false as const, orphan: true as const };
      }
      logger.warn({ providerReference: input.providerReference }, 'Webhook for unknown payment reference');
      return { applied: false as const };
    }

    // A checkout we expired as abandoned can still be paid late. Real money
    // beats our bookkeeping: a SUCCEEDED webhook reopens it rather than being
    // dropped as a replay of an already-finished payment.
    const reopen =
      input.outcome === 'SUCCEEDED' &&
      payment.status === 'FAILED' &&
      payment.failureReason === ABANDONED_REASON;
    const claimFrom = reopen
      ? ({ status: 'FAILED', failureReason: ABANDONED_REASON } as const)
      : ({ status: 'PENDING' } as const);

    const update = computeGatewayLedgerUpdate(
      reopen ? { ...payment, status: 'PENDING' } : payment,
      payment.invoice,
      input.outcome,
    );

    if (!update.apply) {
      logger.info(
        { paymentId: payment.id, status: payment.status },
        'Gateway webhook ignored — payment already settled (idempotent replay)',
      );
      return { applied: false as const };
    }

    if (
      input.outcome === 'SUCCEEDED' &&
      input.gatewayReported &&
      (input.gatewayReported.amountMinor !== payment.amountMinor ||
        input.gatewayReported.currency.toUpperCase() !== payment.currency.toUpperCase())
    ) {
      logger.error(
        {
          paymentId: payment.id,
          expected: { amountMinor: payment.amountMinor, currency: payment.currency },
          reported: input.gatewayReported,
        },
        'Gateway amount/currency mismatch — payment NOT settled, flagged for review',
      );
      await prisma.payment.updateMany({
        where: { id: payment.id, ...claimFrom },
        data: { failureReason: 'Gateway reported an amount or currency that does not match — needs manual review.' },
      });
      await auditService.record({
        actorId: null,
        action: 'UPDATE',
        entity: 'Payment',
        entityId: payment.id,
        studentProfileId: payment.invoice.studentProfileId,
        changes: { flagged: { from: null, to: 'gateway_amount_mismatch' } },
      });
      return { applied: false as const, flagged: true as const };
    }

    // Atomic claim: the status guard on `updateMany` means that of any number
    // of concurrent redeliveries only one sees count === 1, and only that one
    // touches the invoice or notifies. The invoice is re-read inside the
    // transaction so the increment is not computed from a stale snapshot.
    const claimed = await prisma.$transaction(async (tx) => {
      const result = await tx.payment.updateMany({
        where: { id: payment.id, ...claimFrom },
        data: {
          status: update.paymentStatus,
          ...(update.paymentStatus === 'SUCCEEDED' ? { paidAt: new Date(), failureReason: null } : {}),
          ...(update.paymentStatus === 'FAILED'
            ? { failureReason: 'Declined by the payment gateway.' }
            : {}),
        },
      });
      if (result.count !== 1) return null;
      if (update.paymentStatus !== 'SUCCEEDED') return { settled: false, overpaidMinor: 0 };

      const invoice = await tx.invoice.findUniqueOrThrow({
        where: { id: payment.invoice.id },
        select: { totalMinor: true, paidMinor: true },
      });
      const fresh = computeGatewayLedgerUpdate(
        { status: 'PENDING', amountMinor: payment.amountMinor },
        invoice,
        'SUCCEEDED',
      ).invoice;
      if (!fresh) return { settled: false, overpaidMinor: 0 };
      await tx.invoice.update({
        where: { id: payment.invoice.id },
        data: {
          paidMinor: fresh.paidMinor,
          status: fresh.status,
          ...(fresh.settled ? { paidAt: new Date() } : {}),
        },
      });

      // The ledger clamps paidMinor at the invoice total; the excess is real
      // money that must be refunded or credited, so it is recorded on the
      // payment instead of vanishing into the clamp.
      const overpaidMinor = Math.max(0, invoice.paidMinor + payment.amountMinor - invoice.totalMinor);
      if (overpaidMinor > 0) {
        await tx.payment.updateMany({
          where: { id: payment.id },
          data: { failureReason: `Overpaid by ${overpaidMinor} minor units — refund or credit required.` },
        });
      }
      return { settled: fresh.settled, overpaidMinor };
    });

    if (!claimed) {
      logger.info(
        { paymentId: payment.id },
        'Gateway webhook ignored — payment claimed by a concurrent delivery (idempotent replay)',
      );
      return { applied: false as const };
    }

    // actorId is null — this change was made by the gateway's webhook, not a
    // signed-in user, and AuditLog.actorId is nullable for exactly this case.
    await auditService.record({
      actorId: null,
      action: 'UPDATE',
      entity: 'Payment',
      entityId: payment.id,
      studentProfileId: payment.invoice.studentProfileId,
      changes: { status: { from: 'PENDING', to: update.paymentStatus } },
    });

    if (claimed.overpaidMinor > 0) {
      logger.error(
        {
          paymentId: payment.id,
          invoiceId: payment.invoice.id,
          overpaidMinor: claimed.overpaidMinor,
          currency: payment.invoice.currency,
        },
        'Gateway payment exceeds the invoice total — overpayment recorded, needs refund or credit',
      );
      await auditService.record({
        actorId: null,
        action: 'UPDATE',
        entity: 'Payment',
        entityId: payment.id,
        studentProfileId: payment.invoice.studentProfileId,
        changes: { flagged: { from: null, to: 'overpaid' }, overpaidMinor: claimed.overpaidMinor },
      });
      await notifyStaffOfOverpayment({
        invoiceNumber: payment.invoice.number,
        invoiceId: payment.invoice.id,
        overpaidMinor: claimed.overpaidMinor,
        currency: payment.invoice.currency,
      });
    }

    if (update.paymentStatus === 'SUCCEEDED') {
      if (claimed.settled) await syncInsuranceForInvoice(payment.invoice.id, 'ACTIVE');

      await notificationService.dispatch({
        userId: payment.invoice.studentProfile.userId,
        event: 'payment.received',
        title: claimed.settled ? 'Your invoice is paid in full' : 'We have received your payment',
        actionUrl: `/portal/invoices/${payment.invoice.id}`,
        emailTemplate: 'payment-received',
        emailData: { amountMinor: payment.amountMinor, currency: payment.invoice.currency },
      });
    } else {
      await notificationService.dispatch({
        userId: payment.invoice.studentProfile.userId,
        event: 'payment.proof_rejected',
        title: 'We could not confirm your payment',
        body: 'Your card payment was declined by the payment provider. Please try again or use the bank details on your invoice.',
        actionUrl: `/portal/invoices/${payment.invoice.id}`,
        emailTemplate: 'payment-proof-rejected',
        emailData: { reason: 'Your card payment was declined by the payment provider.' },
      });
    }

    logger.info(
      { paymentId: payment.id, outcome: input.outcome, settled: claimed.settled },
      'Gateway payment outcome applied',
    );

    return { applied: true as const, paymentId: payment.id };
  },

  /**
   * Real money arrived for a checkout with no Payment row — the session was
   * opened but saving its Payment failed (see portal startPayment). It is
   * not booked automatically (amount and invoice come from the gateway and
   * the row never existed), but it must not vanish into a log line: audit it
   * against the invoice and alert every admin to reconcile by hand.
   */
  async reportOrphanGatewayPayment(input: {
    providerReference: string;
    invoiceId: string;
    gatewayReported?: { amountMinor: number; currency: string };
  }): Promise<void> {
    logger.error(
      { providerReference: input.providerReference, invoiceId: input.invoiceId, reported: input.gatewayReported },
      'Gateway payment SUCCEEDED for a checkout with no Payment row — needs manual reconciliation',
    );
    const invoice = await prisma.invoice.findUnique({
      where: { id: input.invoiceId },
      select: { id: true, number: true, studentProfileId: true },
    });
    if (!invoice) {
      logger.error({ invoiceId: input.invoiceId }, 'Orphan gateway payment names an invoice that does not exist');
      return;
    }
    const amount = input.gatewayReported
      ? formatMoney(input.gatewayReported.amountMinor, input.gatewayReported.currency.toUpperCase())
      : 'an unknown amount';
    await afterCommit('orphan payment alert', { invoiceId: invoice.id }, async () => {
      await auditService.record({
        actorId: null,
        action: 'UPDATE',
        entity: 'Invoice',
        entityId: invoice.id,
        studentProfileId: invoice.studentProfileId,
        changes: {
          flagged: { from: null, to: 'unrecorded_gateway_payment' },
          providerReference: input.providerReference,
          reported: input.gatewayReported ?? null,
        },
      });
      await notifyStaff({
        invoiceId: invoice.id,
        title: `Unrecorded payment on invoice ${invoice.number}`,
        body: `The payment gateway reports ${amount} paid (reference ${input.providerReference}) but the platform has no record of that checkout. Record the payment manually after confirming it in the gateway dashboard.`,
      });
    });
  },

  /**
   * True while a gateway checkout opened in the last hour is still PENDING —
   * the student is presumably mid-payment, and a second session would let
   * them pay the same balance twice. The hosted-page URL is not stored, so
   * it cannot be re-shown; the caller tells the student to wait instead.
   */
  async hasActiveGatewayCheckout(invoiceId: string): Promise<boolean> {
    const count = await prisma.payment.count({
      where: {
        invoiceId,
        status: 'PENDING',
        provider: { not: null },
        createdAt: { gt: new Date(Date.now() - ACTIVE_CHECKOUT_WINDOW_MS) },
      },
    });
    return count > 0;
  },

  /**
   * Takes a short per-invoice lease before a gateway checkout is opened.
   * `updateMany` with the expiry in the WHERE is an atomic compare-and-set,
   * so of two concurrent "Pay now" requests (a double click) exactly one
   * gets the lease; the other is told a payment is already in progress.
   * Returns the lease token to pass to `releaseCheckout`, or null.
   */
  async claimCheckout(invoiceId: string): Promise<Date | null> {
    const now = new Date();
    const until = new Date(now.getTime() + CHECKOUT_CLAIM_MS);
    const claimed = await prisma.invoice.updateMany({
      where: { id: invoiceId, OR: [{ checkoutClaimedUntil: null }, { checkoutClaimedUntil: { lt: now } }] },
      data: { checkoutClaimedUntil: until },
    });
    return claimed.count === 1 ? until : null;
  },

  /** Releases a lease from `claimCheckout` — only if it is still ours. Never throws. */
  async releaseCheckout(invoiceId: string, token: Date): Promise<void> {
    try {
      await prisma.invoice.updateMany({
        where: { id: invoiceId, checkoutClaimedUntil: token },
        data: { checkoutClaimedUntil: null },
      });
    } catch (err) {
      // Harmless: the lease expires on its own after CHECKOUT_CLAIM_MS.
      logger.warn({ err, invoiceId }, 'Failed to release checkout claim');
    }
  },

  /**
   * Fails gateway checkouts nobody completed so they stop cluttering the
   * invoice. Proof-of-payment rows (no `provider`) wait on staff review and
   * are never touched. A late success webhook can still reopen one — see
   * `applyGatewayPaymentOutcome`.
   */
  async expireStalePendingPayments(olderThanHours = 48): Promise<number> {
    const result = await prisma.payment.updateMany({
      where: {
        status: 'PENDING',
        provider: { not: null },
        createdAt: { lt: new Date(Date.now() - olderThanHours * 3_600_000) },
      },
      data: { status: 'FAILED', failureReason: ABANDONED_REASON },
    });
    return result.count;
  },

  /**
   * Refunds a gateway payment (in full, or any number of partial amounts up to what is still refundable) through the
   * provider that took it, then books it: Payment -> REFUNDED, invoice
   * balance recomputed from the payments that still stand. ADMIN_STAFF and
   * SUPER_ADMIN only — enforced here as well as on the route.
   *
   * The Payment is claimed before the gateway is called so a double click
   * cannot refund twice. The claim is rolled back only when the gateway
   * DEFINITELY did not refund (an explicit refusal). When the outcome is
   * unknown (timeout, network, 5xx) the claim is kept — rolling back could
   * hide money that really left — Stripe is retried once with the same
   * idempotency key, and if it is still unknown the admins are alerted; the
   * charge.refunded webhook then confirms it (Stripe only).
   */
  async refundPayment(paymentId: string, actorId: string, amountMinor?: number) {
    const actor = await prisma.user.findUnique({ where: { id: actorId }, select: { role: true } });
    if (!actor || (actor.role !== 'ADMIN_STAFF' && actor.role !== 'SUPER_ADMIN')) {
      throw new ForbiddenError('Only administrators can issue refunds.');
    }

    const payment = await prisma.payment.findUnique({
      where: { id: paymentId },
      select: {
        id: true,
        status: true,
        amountMinor: true,
        refundedMinor: true,
        currency: true,
        provider: true,
        providerReference: true,
        invoice: {
          select: {
            id: true,
            totalMinor: true,
            dueAt: true,
            studentProfileId: true,
            studentProfile: { select: { userId: true } },
          },
        },
      },
    });
    if (!payment) throw new NotFoundError('That payment could not be found.');
    if (payment.status !== 'SUCCEEDED') {
      throw new ValidationError('Only a successful payment can be refunded.');
    }
    if (!payment.provider || !payment.providerReference) {
      throw new ValidationError(
        'Only online card payments can be refunded here. Refund bank transfers outside the platform.',
      );
    }

    const refundableMinor = payment.amountMinor - payment.refundedMinor;
    const refundMinor = amountMinor ?? refundableMinor;
    if (!Number.isInteger(refundMinor) || refundMinor <= 0 || refundMinor > refundableMinor) {
      throw new ValidationError(
        refundableMinor > 0
          ? `Enter a refund amount between 1 and ${refundableMinor} (the amount still refundable).`
          : 'This payment has already been refunded in full.',
      );
    }
    const full = refundMinor === refundableMinor;

    // Optimistic claim on exactly the refundedMinor that was read — a
    // concurrent refund changes it, so refundedMinor can never pass amountMinor.
    const claimed = await prisma.payment.updateMany({
      where: { id: payment.id, status: 'SUCCEEDED', refundedMinor: payment.refundedMinor },
      data: { refundedMinor: { increment: refundMinor }, ...(full ? { status: 'REFUNDED' as const } : {}) },
    });
    if (claimed.count !== 1) {
      throw new ValidationError('That payment is already being refunded.');
    }

    const refundRequest = {
      provider: payment.provider,
      providerReference: payment.providerReference,
      amountMinor: refundMinor,
      currency: payment.currency,
      // Includes what was already refunded so two equal partials do not collide.
      idempotencyKey: `refund-${payment.id}-${payment.refundedMinor}-${refundMinor}`,
    };
    let refundReference: string | undefined;
    try {
      try {
        ({ refundReference } = await refundGatewayPayment(refundRequest));
      } catch (err) {
        // Same idempotency key, so Stripe returns the original refund rather
        // than making a second one. The other gateways have no key — never
        // blind-retry them.
        if (!(err instanceof RefundOutcomeUnknownError) || payment.provider !== 'stripe') throw err;
        logger.warn({ paymentId: payment.id }, 'Stripe refund outcome unknown — retrying with the same idempotency key');
        ({ refundReference } = await refundGatewayPayment(refundRequest));
      }
    } catch (err) {
      if (err instanceof RefundOutcomeUnknownError) {
        // Keep the claim: refundedMinor may overstate until confirmed, which
        // is the safe direction (it blocks a second refund of the same money).
        logger.error(
          { paymentId: payment.id, refundMinor, provider: payment.provider },
          'Refund outcome unknown — claim kept, needs confirmation in the gateway dashboard',
        );
        await afterCommit('unknown refund alert', { paymentId: payment.id }, async () => {
          await auditService.record({
            actorId,
            action: 'UPDATE',
            entity: 'Payment',
            entityId: payment.id,
            studentProfileId: payment.invoice.studentProfileId,
            changes: { flagged: { from: null, to: 'refund_outcome_unknown' }, refundedMinor: refundMinor },
          });
          await notifyStaff({
            invoiceId: payment.invoice.id,
            title: 'Refund outcome unknown — check the payment gateway',
            body: `A refund of ${formatMoney(refundMinor, payment.currency)} was sent to ${payment.provider} but its outcome could not be confirmed. It has been recorded as refunded. Check the gateway dashboard; if it did not go through, correct the payment by hand.`,
          });
        });
        await prisma.$transaction((tx) => recomputeInvoiceBalance(tx, payment.invoice.id));
        throw err;
      }
      // Undo only our own claim: compare-and-set on the value we wrote. If a
      // gateway refund webhook has moved refundedMinor since, that value is
      // the gateway's truth and must not be decremented away.
      const rolledBack = await prisma.payment.updateMany({
        where: { id: payment.id, refundedMinor: payment.refundedMinor + refundMinor },
        data: { status: 'SUCCEEDED', refundedMinor: payment.refundedMinor },
      });
      if (rolledBack.count !== 1) {
        logger.error(
          { paymentId: payment.id, refundMinor },
          'Refund claim not rolled back — refundedMinor changed concurrently (gateway webhook); reconcile manually',
        );
      }
      throw err;
    }

    // If the process dies here, Stripe's charge.refunded webhook
    // (applyGatewayRefund) recomputes the invoice from the claimed
    // refundedMinor. Paystack/Flutterwave refunds have no webhook handler:
    // they heal through reconcileInvoiceBalances, run daily by the
    // overdue-invoices cron (src/jobs/billing.job.ts).
    const invoice = await prisma.$transaction((tx) => recomputeInvoiceBalance(tx, payment.invoice.id));

    await auditService.record({
      actorId,
      action: 'UPDATE',
      entity: 'Payment',
      entityId: payment.id,
      studentProfileId: payment.invoice.studentProfileId,
      changes: {
        status: { from: 'SUCCEEDED', to: full ? 'REFUNDED' : 'SUCCEEDED (partial refund)' },
        refundedMinor: refundMinor,
        totalRefundedMinor: payment.refundedMinor + refundMinor,
        provider: payment.provider,
        refundReference: refundReference ?? null,
        invoiceStatus: invoice.status,
      },
    });

    if (invoice.status !== 'PAID') await syncInsuranceForInvoice(payment.invoice.id, 'CANCELLED');

    await notificationService.dispatch({
      userId: payment.invoice.studentProfile.userId,
      event: 'payment.received',
      title: 'A refund has been issued',
      body: `We have refunded ${formatMoney(refundMinor, payment.currency)} to your original payment method. It can take a few days to appear.`,
      actionUrl: `/portal/invoices/${payment.invoice.id}`,
    });

    logger.info({ paymentId: payment.id, refundMinor, full, actorId }, 'Payment refunded');
    return { refundedMinor: refundMinor, full, invoiceStatus: invoice.status };
  },

  /**
   * Applies a refund the gateway reports (Stripe `charge.refunded`) — made in
   * the gateway dashboard, or the echo of one issued in-app.
   *
   * `gatewayRefundedMinor` is the gateway's CUMULATIVE refunded amount for
   * the charge, so the update is "raise refundedMinor to this", never "add
   * this": a replayed or out-of-order event, or the echo of an in-app refund
   * (which claims refundedMinor before calling the gateway), finds nothing
   * new and changes nothing. refundedMinor is never lowered here.
   *
   * The invoice is recomputed from payments on every delivery, which is what
   * heals an in-app refund whose process died before its invoice update.
   */
  async applyGatewayRefund(input: { providerReference: string; gatewayRefundedMinor: number }) {
    if (!Number.isInteger(input.gatewayRefundedMinor) || input.gatewayRefundedMinor < 0) {
      logger.error({ ...input }, 'Gateway refund webhook carried an invalid amount — ignored');
      return { applied: false as const };
    }

    const payment = await prisma.payment.findUnique({
      where: { providerReference: input.providerReference },
      select: {
        id: true,
        status: true,
        amountMinor: true,
        refundedMinor: true,
        chargebackMinor: true,
        currency: true,
        invoice: {
          select: { id: true, number: true, studentProfileId: true, studentProfile: { select: { userId: true } } },
        },
      },
    });
    if (!payment) {
      logger.warn({ providerReference: input.providerReference }, 'Refund webhook for unknown payment reference');
      return { applied: false as const };
    }
    if (payment.status !== 'SUCCEEDED' && payment.status !== 'REFUNDED') {
      // A refund on a payment we never settled (e.g. one flagged for an
      // amount mismatch) — the books never counted it, so there is nothing
      // to reverse, but a human must look.
      logger.error(
        { paymentId: payment.id, status: payment.status, gatewayRefundedMinor: input.gatewayRefundedMinor },
        'Gateway refund on a payment that is not settled — not applied, needs review',
      );
      await notifyStaff({
        invoiceId: payment.invoice.id,
        title: `Refund on unsettled payment — invoice ${payment.invoice.number}`,
        body: `The payment gateway reports a refund on a payment this platform never marked as paid (status ${payment.status}). Review it.`,
      });
      return { applied: false as const };
    }

    let current = { refundedMinor: payment.refundedMinor, chargebackMinor: payment.chargebackMinor };
    let appliedMinor = 0;
    let target = current.refundedMinor;
    for (let attempt = 1; attempt <= REFUND_CAS_ATTEMPTS; attempt++) {
      // The gateway's figure excludes chargebacks; our refundedMinor includes them.
      target = Math.min(payment.amountMinor, input.gatewayRefundedMinor + current.chargebackMinor);
      if (target <= current.refundedMinor) break;

      const claimed = await prisma.payment.updateMany({
        where: { id: payment.id, refundedMinor: current.refundedMinor, chargebackMinor: current.chargebackMinor },
        data: { refundedMinor: target, ...(target >= payment.amountMinor ? { status: 'REFUNDED' as const } : {}) },
      });
      if (claimed.count === 1) {
        appliedMinor = target - current.refundedMinor;
        break;
      }
      if (attempt === REFUND_CAS_ATTEMPTS) {
        // Throwing makes the webhook non-2xx, so the gateway redelivers.
        throw new Error('Refund webhook lost the refundedMinor compare-and-set repeatedly — retry');
      }
      current = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        select: { refundedMinor: true, chargebackMinor: true },
      });
    }

    const invoice = await prisma.$transaction((tx) => recomputeInvoiceBalance(tx, payment.invoice.id));

    if (appliedMinor === 0) {
      if (invoice.changed) {
        logger.warn(
          { paymentId: payment.id, invoiceId: payment.invoice.id, invoiceStatus: invoice.status },
          'Invoice balance healed from payments on refund webhook (interrupted in-app refund?)',
        );
        await afterCommit('refund heal audit', { paymentId: payment.id }, () =>
          auditService.record({
            actorId: null,
            action: 'UPDATE',
            entity: 'Invoice',
            entityId: payment.invoice.id,
            studentProfileId: payment.invoice.studentProfileId,
            changes: { reconciled: { paidMinor: invoice.paidMinor, status: invoice.status }, source: 'gateway_refund_webhook' },
          }),
        );
        if (invoice.status !== 'PAID') await syncInsuranceForInvoice(payment.invoice.id, 'CANCELLED');
      } else {
        logger.info({ paymentId: payment.id }, 'Refund webhook already reflected — idempotent no-op');
      }
      return { applied: false as const, invoiceStatus: invoice.status, healed: invoice.changed };
    }

    // A refund the platform did not initiate — made in the gateway dashboard.
    await afterCommit('external refund audit/notify', { paymentId: payment.id }, async () => {
      await auditService.record({
        actorId: null,
        action: 'UPDATE',
        entity: 'Payment',
        entityId: payment.id,
        studentProfileId: payment.invoice.studentProfileId,
        changes: {
          refundedMinor: appliedMinor,
          totalRefundedMinor: target,
          source: 'gateway_refund_webhook',
          invoiceStatus: invoice.status,
        },
      });
      if (invoice.status !== 'PAID') await syncInsuranceForInvoice(payment.invoice.id, 'CANCELLED');

      await notificationService.dispatch({
        userId: payment.invoice.studentProfile.userId,
        event: 'payment.received',
        title: 'A refund has been issued',
        body: `We have refunded ${formatMoney(appliedMinor, payment.currency)} to your original payment method. It can take a few days to appear.`,
        actionUrl: `/portal/invoices/${payment.invoice.id}`,
      });
      await notifyStaff({
        invoiceId: payment.invoice.id,
        title: `Refund made outside the platform — invoice ${payment.invoice.number}`,
        body: `The payment gateway reports a refund of ${formatMoney(appliedMinor, payment.currency)} that was not issued from this platform. The invoice is now ${invoice.status}.`,
      });
    });

    logger.info({ paymentId: payment.id, appliedMinor, totalRefundedMinor: target }, 'Gateway refund applied');
    return { applied: true as const, refundedMinor: appliedMinor, invoiceStatus: invoice.status };
  },

  /**
   * A refund the gateway later reports as FAILED (Stripe
   * `charge.refund.updated` / `refund.failed`): the money did not go back to
   * the cardholder. refundedMinor is deliberately NOT lowered automatically —
   * whether to retry the refund or reinstate the balance is an admin
   * decision — but it is audited and every admin is alerted.
   */
  async reportFailedGatewayRefund(input: {
    providerReference: string;
    refundReference: string;
    amountMinor: number;
    failureReason?: string | null;
  }) {
    const payment = await prisma.payment.findUnique({
      where: { providerReference: input.providerReference },
      select: { id: true, currency: true, invoice: { select: { id: true, number: true, studentProfileId: true } } },
    });
    if (!payment) {
      logger.warn({ ...input }, 'Failed-refund webhook for unknown payment reference');
      return { reported: false as const };
    }
    logger.error({ paymentId: payment.id, ...input }, 'Gateway reports a refund FAILED — needs admin action');
    await afterCommit('failed refund alert', { paymentId: payment.id }, async () => {
      await auditService.record({
        actorId: null,
        action: 'UPDATE',
        entity: 'Payment',
        entityId: payment.id,
        studentProfileId: payment.invoice.studentProfileId,
        changes: {
          flagged: { from: null, to: 'refund_failed' },
          refundReference: input.refundReference,
          amountMinor: input.amountMinor,
          failureReason: input.failureReason ?? null,
        },
      });
      await notifyStaff({
        invoiceId: payment.invoice.id,
        title: `Refund failed — invoice ${payment.invoice.number}`,
        body: `A refund of ${formatMoney(input.amountMinor, payment.currency)} (${input.refundReference}) failed at the payment gateway${input.failureReason ? ` (${input.failureReason})` : ''}. The platform still shows it as refunded — retry it in the gateway or correct the payment by hand.`,
      });
    });
    return { reported: true as const, paymentId: payment.id };
  },

  /**
   * Records a chargeback (Stripe `charge.dispute.*`) against the payment and
   * tells the admins. Only a LOST dispute moves money in the books: the
   * disputed amount is booked as a chargeback (counted in refundedMinor, so it
   * also cannot be refunded a second time in-app, and in chargebackMinor) and
   * the invoice is recomputed. Unlike a voluntary refund, the debt stands:
   * the invoice returns to SENT/OVERDUE/PARTIALLY_PAID and is payable again
   * (see deriveInvoiceStatus). Opening a dispute or winning it leaves the
   * balance alone.
   *
   * Idempotent: every write is a compare-and-set on the dispute state it
   * read, so a replay finds the state already applied and does nothing, and
   * a late `created` cannot overwrite a closed dispute's outcome.
   */
  async applyGatewayDispute(input: {
    providerReference: string;
    disputeReference: string;
    /** Stripe dispute status: warning_needs_response, needs_response, under_review, won, lost, ... */
    disputeStatus: string;
    /** Disputed amount, minor units. */
    amountMinor: number;
  }) {
    const payment = await prisma.payment.findUnique({
      where: { providerReference: input.providerReference },
      select: {
        id: true,
        status: true,
        amountMinor: true,
        refundedMinor: true,
        chargebackMinor: true,
        currency: true,
        disputeStatus: true,
        disputeReference: true,
        invoice: { select: { id: true, number: true, studentProfileId: true } },
      },
    });
    if (!payment) {
      logger.warn({ providerReference: input.providerReference }, 'Dispute webhook for unknown payment reference');
      return { applied: false as const };
    }

    let current = payment;
    for (let attempt = 1; ; attempt++) {
      const sameDispute = current.disputeReference === input.disputeReference;
      if (sameDispute && current.disputeStatus === input.disputeStatus) {
        logger.info({ paymentId: payment.id, disputeStatus: input.disputeStatus }, 'Dispute webhook replay — no-op');
        return { applied: false as const };
      }
      if (sameDispute && current.disputeStatus && TERMINAL_DISPUTE_STATUSES.has(current.disputeStatus)) {
        logger.info(
          { paymentId: payment.id, have: current.disputeStatus, got: input.disputeStatus },
          'Dispute webhook arrived after the dispute closed — ignored',
        );
        return { applied: false as const };
      }

      const lost = input.disputeStatus === 'lost';
      const settled = current.status === 'SUCCEEDED' || current.status === 'REFUNDED';
      // Only money the books counted can be charged back out of them.
      const chargebackMinor =
        lost && settled
          ? Math.max(0, Math.min(input.amountMinor, payment.amountMinor - current.refundedMinor))
          : 0;
      const refundedMinor = current.refundedMinor + chargebackMinor;

      const claimed = await prisma.payment.updateMany({
        where: {
          id: payment.id,
          disputeStatus: current.disputeStatus,
          disputeReference: current.disputeReference,
          refundedMinor: current.refundedMinor,
        },
        data: {
          disputeStatus: input.disputeStatus,
          disputeReference: input.disputeReference,
          ...(chargebackMinor > 0
            ? {
                refundedMinor,
                chargebackMinor: current.chargebackMinor + chargebackMinor,
                ...(refundedMinor >= payment.amountMinor ? { status: 'REFUNDED' as const } : {}),
              }
            : {}),
        },
      });

      if (claimed.count === 1) {
        const invoice =
          chargebackMinor > 0
            ? await prisma.$transaction((tx) => recomputeInvoiceBalance(tx, payment.invoice.id))
            : null;

        const amount = formatMoney(input.amountMinor, payment.currency);
        await afterCommit('dispute audit/notify', { paymentId: payment.id }, async () => {
          await auditService.record({
            actorId: null,
            action: 'UPDATE',
            entity: 'Payment',
            entityId: payment.id,
            studentProfileId: payment.invoice.studentProfileId,
            changes: {
              dispute: { from: current.disputeStatus, to: input.disputeStatus },
              disputeReference: input.disputeReference,
              disputedMinor: input.amountMinor,
              ...(chargebackMinor > 0 ? { chargebackMinor, invoiceStatus: invoice?.status } : {}),
            },
          });
          if (invoice && invoice.status !== 'PAID') await syncInsuranceForInvoice(payment.invoice.id, 'CANCELLED');

          await notifyStaff({
            invoiceId: payment.invoice.id,
            title:
              input.disputeStatus === 'won'
                ? `Dispute won — invoice ${payment.invoice.number}`
                : lost
                  ? `Dispute lost — invoice ${payment.invoice.number}`
                  : `Payment disputed — invoice ${payment.invoice.number}`,
            body: lost
              ? `The cardholder's chargeback of ${amount} was upheld and reversed out of the invoice, which is now ${invoice?.status ?? 'unchanged'} — the balance is owed again and the invoice is payable.`
              : input.disputeStatus === 'won'
                ? `The chargeback of ${amount} was resolved in our favour. No change to the invoice.`
                : `The cardholder has disputed ${amount} (status: ${input.disputeStatus}). Respond in the payment gateway dashboard before the deadline.`,
          });
        });

        logger.warn(
          { paymentId: payment.id, disputeStatus: input.disputeStatus, chargebackMinor },
          'Payment dispute recorded',
        );
        return { applied: true as const, chargebackMinor, invoiceStatus: invoice?.status };
      }

      if (attempt >= REFUND_CAS_ATTEMPTS) {
        throw new Error('Dispute webhook lost the payment compare-and-set repeatedly — retry');
      }
      current = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        select: {
          id: true,
          status: true,
          amountMinor: true,
          refundedMinor: true,
          chargebackMinor: true,
          currency: true,
          disputeStatus: true,
          disputeReference: true,
          invoice: { select: { id: true, number: true, studentProfileId: true } },
        },
      });
    }
  },

  /**
   * Self-healing sweep: recomputes paidMinor/status for invoices with a
   * refunded/charged-back payment touched in the last `sinceDays` days, so
   * an in-app refund interrupted after the gateway call (refundedMinor
   * claimed, invoice never updated) is corrected. This is the ONLY repair
   * path for Paystack/Flutterwave refunds (no refund webhook). Run daily by
   * the overdue-invoices cron (src/jobs/billing.job.ts).
   *
   * Safe to call repeatedly: derived only from Payment rows, writes only
   * invoices that have drifted. Bounded by `limit` (max 1000) and
   * `sinceDays` (max 90); one invoice failing does not stop the rest.
   * Returns how many invoices were healed.
   */
  async reconcileInvoiceBalances(options: { sinceDays?: number; limit?: number } = {}): Promise<number> {
    const sinceDays = Math.min(Math.max(options.sinceDays ?? 7, 1), 90);
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
    const since = new Date(Date.now() - sinceDays * 86_400_000);
    const invoices = await prisma.invoice.findMany({
      where: {
        status: { in: RECOMPUTABLE_STATUSES },
        payments: { some: { refundedMinor: { gt: 0 }, updatedAt: { gte: since } } },
      },
      select: { id: true },
      orderBy: { updatedAt: 'desc' },
      take: limit,
    });

    let healed = 0;
    for (const { id } of invoices) {
      try {
        const result = await prisma.$transaction((tx) => recomputeInvoiceBalance(tx, id));
        if (result.changed) {
          healed++;
          logger.warn({ invoiceId: id, ...result }, 'Invoice balance reconciled from payments');
          if (result.status !== 'PAID') await syncInsuranceForInvoice(id, 'CANCELLED');
        }
      } catch (err) {
        logger.error({ err, invoiceId: id }, 'Invoice reconcile failed — continuing with the rest');
      }
    }
    return healed;
  },

  /** Recomputes a single invoice's balance from its payments (admin "reconcile"). */
  async reconcileInvoiceBalance(invoiceId: string) {
    const result = await prisma.$transaction((tx) => recomputeInvoiceBalance(tx, invoiceId));
    // Same as the batch sweep: cover linked to an invoice that is no longer
    // fully paid must not stay active.
    if (result.changed && result.status !== 'PAID') await syncInsuranceForInvoice(invoiceId, 'CANCELLED');
    return result;
  },

  /** Marks a draft invoice SENT and notifies the student it is ready. */
  async markSent(invoiceId: string, actorId: string) {
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        status: true,
        number: true,
        studentProfileId: true,
        studentProfile: { select: { userId: true } },
      },
    });
    if (!invoice) throw new NotFoundError('That invoice could not be found.');
    if (invoice.status !== 'DRAFT') {
      throw new ValidationError('Only a draft invoice can be sent.');
    }

    await prisma.invoice.update({
      where: { id: invoiceId },
      data: { status: 'SENT', issuedAt: new Date() },
    });

    await auditService.record({
      actorId,
      action: 'UPDATE',
      entity: 'Invoice',
      entityId: invoiceId,
      studentProfileId: invoice.studentProfileId,
      changes: { status: { from: 'DRAFT', to: 'SENT' } },
    });

    await notificationService.dispatch({
      userId: invoice.studentProfile.userId,
      event: 'invoice.issued',
      title: `Invoice ${invoice.number} is ready`,
      actionUrl: `/portal/invoices/${invoiceId}`,
      emailTemplate: 'invoice-issued',
      emailData: { invoiceNumber: invoice.number },
    });
  },

  /**
   * Records that an overdue reminder went out, and sends it. With
   * `minIntervalDays` the stamp is claimed atomically and nothing is sent if
   * a reminder already went out inside that window, so overlapping or
   * repeated job runs never re-email the same invoice. Returns whether a
   * reminder was sent.
   *
   * `onClaim` receives the stamp written and the value it replaced, so a
   * caller that abandons the send (job item timeout) can undo exactly this
   * claim with `releaseReminderClaim`.
   */
  async recordReminderSent(
    invoiceId: string,
    options: { minIntervalDays?: number; onClaim?: (claim: ReminderClaim) => void } = {},
  ): Promise<boolean> {
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        number: true,
        studentProfileId: true,
        reminderSentAt: true,
        studentProfile: { select: { userId: true } },
      },
    });
    if (!invoice) throw new NotFoundError('That invoice could not be found.');

    if (options.minIntervalDays !== undefined) {
      const cutoff = new Date(Date.now() - options.minIntervalDays * 86_400_000);
      const previous = invoice.reminderSentAt ?? null;
      const stamp = new Date();
      const claimed = await prisma.invoice.updateMany({
        where: {
          id: invoiceId,
          status: { in: ['OVERDUE', 'PARTIALLY_PAID'] },
          OR: [{ reminderSentAt: null }, { reminderSentAt: { lt: cutoff } }],
          // Still the value read above, so `previous` is exactly what we replace.
          AND: [{ reminderSentAt: previous }],
        },
        data: { reminderSentAt: stamp },
      });
      if (claimed.count !== 1) return false;
      options.onClaim?.({ invoiceId, previous, stamp });
    } else {
      await prisma.invoice.update({
        where: { id: invoiceId },
        data: { reminderSentAt: new Date() },
      });
    }

    await notificationService.dispatch({
      userId: invoice.studentProfile.userId,
      event: 'invoice.reminder',
      title: `Reminder: Invoice ${invoice.number} is due`,
      actionUrl: `/portal/invoices/${invoiceId}`,
      emailTemplate: 'invoice-reminder',
      emailData: { invoiceNumber: invoice.number },
    });
    return true;
  },

  /**
   * Undoes a reminder claim from `recordReminderSent` — restores the previous
   * `reminderSentAt`, but only if the row still carries our stamp, so a newer
   * claim (another run, a manual reminder) is never clobbered. Returns whether
   * it was released.
   */
  async releaseReminderClaim(claim: ReminderClaim): Promise<boolean> {
    const released = await prisma.invoice.updateMany({
      where: { id: claim.invoiceId, reminderSentAt: claim.stamp },
      data: { reminderSentAt: claim.previous },
    });
    return released.count === 1;
  },

  /**
   * Re-stamps a reminder whose claim was released for taking too long but
   * whose send then completed, so the next run does not send it again.
   */
  async restampReminder(invoiceId: string): Promise<void> {
    await prisma.invoice.updateMany({ where: { id: invoiceId }, data: { reminderSentAt: new Date() } });
  },

  /**
   * Overdue invoices not reminded within `minIntervalDays` (oldest reminder
   * first), skipping `excludeIds` (already attempted this run).
   */
  async listReminderCandidates(
    minIntervalDays = 3,
    limit = 200,
    excludeIds: readonly string[] = [],
  ): Promise<string[]> {
    const cutoff = new Date(Date.now() - minIntervalDays * 86_400_000);
    const rows = await prisma.invoice.findMany({
      where: {
        status: 'OVERDUE',
        OR: [{ reminderSentAt: null }, { reminderSentAt: { lt: cutoff } }],
        ...(excludeIds.length ? { id: { notIn: [...excludeIds] } } : {}),
      },
      select: { id: true },
      orderBy: { reminderSentAt: { sort: 'asc', nulls: 'first' } },
      take: limit,
    });
    return rows.map((row) => row.id);
  },

  /** Total outstanding across a student's open invoices, for the dashboard. */
  async outstandingBalance(studentProfileId: string) {
    const invoices = await prisma.invoice.findMany({
      where: { studentProfileId, status: { in: ['SENT', 'PARTIALLY_PAID', 'OVERDUE'] } },
      select: { totalMinor: true, paidMinor: true, currency: true, dueAt: true },
    });
    if (!invoices.length) return null;

    const totalOutstandingMinor = invoices.reduce(
      (sum, invoice) => sum + (invoice.totalMinor - invoice.paidMinor),
      0,
    );
    const nextDueAt =
      invoices
        .map((invoice) => invoice.dueAt)
        .filter((date): date is Date => date !== null)
        .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;

    return { totalOutstandingMinor, currency: invoices[0]!.currency, nextDueAt };
  },
};
