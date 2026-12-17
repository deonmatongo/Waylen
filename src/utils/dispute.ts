/**
 * Plain-language label for a payment's card dispute (chargeback) state, for
 * the admin invoice page. Stripe dispute statuses are stored verbatim on
 * Payment.disputeStatus.
 */
import { formatMoney } from './format.js';

export type DisputeTone = 'negative' | 'warning' | 'positive' | 'neutral';

export interface DisputeSummary {
  label: string;
  tone: DisputeTone;
  reference: string | null;
}

interface DisputedPayment {
  disputeStatus: string | null;
  disputeReference: string | null;
  chargebackMinor: number;
  currency: string;
}

export function describeDispute(payment: DisputedPayment): DisputeSummary | null {
  const status = payment.disputeStatus;
  if (!status) return null;
  const reference = payment.disputeReference;

  switch (status) {
    case 'lost': {
      const charged =
        payment.chargebackMinor > 0
          ? `, ${formatMoney(payment.chargebackMinor, payment.currency)} charged back`
          : '';
      return { label: `Disputed: lost${charged}`, tone: 'negative', reference };
    }
    case 'won':
      return { label: 'Disputed: won, no money lost', tone: 'positive', reference };
    case 'warning_closed':
      return { label: 'Dispute inquiry closed', tone: 'neutral', reference };
    case 'prevented':
      return { label: 'Dispute prevented', tone: 'neutral', reference };
    case 'needs_response':
    case 'warning_needs_response':
      return { label: 'Disputed: response needed in Stripe', tone: 'negative', reference };
    case 'under_review':
    case 'warning_under_review':
      return { label: 'Disputed: under review', tone: 'warning', reference };
    default:
      return { label: `Disputed: ${status.replace(/_/g, ' ')}`, tone: 'warning', reference };
  }
}
