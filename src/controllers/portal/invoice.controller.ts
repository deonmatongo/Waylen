/**
 * Invoices & Payments (PRD §5.2). Behind FEATURE_PAYMENTS.
 */
import type { Request, Response } from 'express';
import { billingService } from '../../services/billing.service.js';
import { storageService } from '../../services/storage.service.js';
import { cancelCheckoutSession, createCheckoutSession } from '../../services/payments/gateway.service.js';
import { logger } from '../../config/logger.js';
import { findStudentByUserId } from '../../models/student.model.js';
import { submitProofOfPaymentSchema } from '../../validators/billing.validator.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';

const CHECKOUT_IN_PROGRESS =
  'A card payment for this invoice is already in progress. If you have just paid, it is being confirmed — please check back shortly. Otherwise you can try again in about an hour.';

export async function index(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');

  const requestedPage = Number.parseInt(typeof req.query.page === 'string' ? req.query.page : '1', 10);
  const results = await billingService.listPageForStudent(student.id, {
    page: Number.isFinite(requestedPage) ? requestedPage : 1,
    perPage: 20,
  });

  res.render('portal/invoices/index', {
    title: 'Invoices & payments',
    layout: 'layouts/portal',
    invoices: results.items,
    results,
    baseUrl: '/portal/invoices',
  });
}

export async function show(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');

  const invoice = await billingService.findForStudent(req.params.id as string, student.id);

  // Gateways bounce the student back with ?payment=… before (or without) the
  // webhook having settled the invoice, so say so rather than show a stale
  // balance with no explanation. Rendered inline: a flash would only appear
  // on the *next* request.
  const returned = req.query.payment;
  const paymentNotice =
    returned === 'return' || returned === 'success'
      ? invoice.status === 'PAID'
        ? { type: 'success', message: 'Payment received — thank you. This invoice is paid in full.' }
        : {
            type: 'info',
            message:
              'Payment received — we are confirming it with the payment provider. This invoice will update shortly.',
          }
      : returned === 'cancelled'
        ? { type: 'info', message: 'Your card payment was cancelled and you have not been charged.' }
        : null;

  res.render('portal/invoices/show', {
    title: `Invoice ${invoice.number}`,
    layout: 'layouts/portal',
    invoice,
    paymentNotice,
  });
}

/**
 * Creates a gateway checkout session and redirects the student to it (PRD
 * §8.1, phase 3). Bank transfer, SWIFT, Revolut and cash are handled
 * separately via the proof-of-payment upload below.
 *
 * Which gateway is used is decided by `createCheckoutSession` from the
 * invoice's currency — see `src/services/payments/gateway.service.ts` for the
 * reasoning. If that gateway's secret key is not configured, the session is
 * `null` and the student sees the same "not switched on yet" message as
 * before, scoped to that invoice's gateway rather than every online payment.
 */
export async function startPayment(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');

  // Ownership check before the invoice row is touched at all.
  const owned = await billingService.findForStudent(req.params.id as string, student.id);

  // Check-then-create races on a double click: both requests would see "no
  // active checkout" and each open a session the student could pay. The
  // lease makes this section single-flight per invoice; the loser is sent
  // back with the same "already in progress" message.
  const claim = await billingService.claimCheckout(owned.id);
  if (!claim) {
    req.flash('info', CHECKOUT_IN_PROGRESS);
    res.redirect(`/portal/invoices/${owned.id}`);
    return;
  }

  let checkoutUrl: string;
  try {
    // Re-read under the lease — a payment may have landed since.
    const invoice = await billingService.findForStudent(owned.id, student.id);

    if (!['SENT', 'PARTIALLY_PAID', 'OVERDUE'].includes(invoice.status)) {
      throw new ValidationError('This invoice is not open for payment.');
    }

    const outstandingMinor = invoice.totalMinor - invoice.paidMinor;
    if (outstandingMinor <= 0) {
      req.flash('info', 'This invoice is already paid in full.');
      res.redirect(`/portal/invoices/${invoice.id}`);
      return;
    }

    // A second session while one is open lets the student pay the same balance
    // twice. The hosted-page URL is not stored, so tell them to wait/check.
    if (await billingService.hasActiveGatewayCheckout(invoice.id)) {
      req.flash('info', CHECKOUT_IN_PROGRESS);
      res.redirect(`/portal/invoices/${invoice.id}`);
      return;
    }

    const session = await createCheckoutSession({
      invoiceId: invoice.id,
      invoiceNumber: invoice.number,
      amountMinor: outstandingMinor,
      currency: invoice.currency,
      studentEmail: req.currentUser!.email,
      studentName: req.currentUser!.fullName,
    });

    if (!session) {
      req.flash('info', 'Online card payment is not switched on yet. Please use the bank details on your invoice.');
      res.redirect(`/portal/invoices/${invoice.id}`);
      return;
    }

    try {
      await billingService.createPendingGatewayPayment({
        invoiceId: invoice.id,
        method: session.method,
        provider: session.provider,
        providerReference: session.providerReference,
        amountMinor: outstandingMinor,
        currency: invoice.currency,
      });
    } catch (err) {
      // The session exists but the books would not recognise a payment on
      // it — close it before the student can pay it.
      const cancelled = await cancelCheckoutSession(session);
      logger.error(
        { err, invoiceId: invoice.id, providerReference: session.providerReference, cancelled },
        'Could not record a gateway checkout — session cancelled where the gateway allows it',
      );
      throw err;
    }
    checkoutUrl = session.checkoutUrl;
  } finally {
    // The PENDING Payment row now guards the invoice for the rest of the
    // active-checkout window, so the short lease can go.
    await billingService.releaseCheckout(owned.id, claim);
  }

  res.redirect(checkoutUrl);
}

export async function uploadProof(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');

  // Validate the fields and the file together so every problem shows at once.
  const parsed = submitProofOfPaymentSchema.safeParse(req.body);
  const missingFile = 'Please attach a copy of your receipt or transfer confirmation.';
  if (!parsed.success || !req.file) {
    throw new ValidationError(
      parsed.success ? missingFile : 'Please tell us how much you paid and by which method.',
      {
        ...(parsed.success ? {} : parsed.error.flatten().fieldErrors),
        ...(req.file ? {} : { document: [missingFile] }),
      },
    );
  }

  // Ownership + status check before anything is written to storage.
  await billingService.findForStudent(req.params.id as string, student.id);

  const stored = await storageService.store(req.file.buffer, {
    studentProfileId: student.id,
    originalFilename: req.file.originalname,
  });

  await billingService.submitProofOfPayment({
    invoiceId: req.params.id as string,
    studentProfileId: student.id,
    method: parsed.data.method,
    amountMinor: parsed.data.amountMinor,
    manualReference: parsed.data.manualReference,
    storageKey: stored.storageKey,
    receiptChecksum: stored.checksumSha256,
  });

  req.flash('success', 'Thanks — we have your proof of payment and will confirm it shortly.');
  res.redirect(`/portal/invoices/${req.params.id}`);
}

/** Renders the invoice ready to print/save as a PDF via the browser. */
export async function receipt(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');

  const invoice = await billingService.findForStudent(req.params.id as string, student.id);
  if (!invoice.payments.some((payment) => payment.status === 'SUCCEEDED')) {
    req.flash('info', 'A receipt is available once at least one payment has been confirmed.');
    res.redirect(`/portal/invoices/${req.params.id}`);
    return;
  }

  res.render('portal/invoices/show', {
    title: `Invoice ${invoice.number}`,
    layout: 'layouts/portal',
    invoice,
    autoPrint: true,
  });
}

/** Printable receipt for a single confirmed payment. */
export async function paymentReceipt(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');

  const receipt = await billingService.findReceiptForStudent(
    req.params.id as string,
    req.params.paymentId as string,
    student.id,
  );

  res.render('portal/invoices/payment-receipt', {
    title: `Receipt ${receipt.receiptNumber}`,
    layout: 'layouts/portal',
    ...receipt,
    student: { fullName: req.currentUser!.fullName },
    autoPrint: true,
  });
}
