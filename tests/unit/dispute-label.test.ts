import { describe, it, expect } from 'vitest';
import ejs from 'ejs';
import path from 'node:path';
import { describeDispute } from '../../src/utils/dispute.js';

const base = { disputeReference: 'dp_123', chargebackMinor: 0, currency: 'EUR' };

describe('describeDispute', () => {
  it('is null for an undisputed payment', () => {
    expect(describeDispute({ ...base, disputeStatus: null, disputeReference: null })).toBeNull();
  });

  it('says how much was charged back on a lost dispute', () => {
    const d = describeDispute({ ...base, disputeStatus: 'lost', chargebackMinor: 12_050 });
    expect(d).toEqual({ label: 'Disputed: lost, €120.50 charged back', tone: 'negative', reference: 'dp_123' });
  });

  it('labels open and closed states', () => {
    expect(describeDispute({ ...base, disputeStatus: 'needs_response' })?.tone).toBe('negative');
    expect(describeDispute({ ...base, disputeStatus: 'under_review' })?.label).toBe('Disputed: under review');
    expect(describeDispute({ ...base, disputeStatus: 'won' })?.tone).toBe('positive');
    expect(describeDispute({ ...base, disputeStatus: 'charge_refunded' })?.label).toBe('Disputed: charge refunded');
  });

  it('renders as a badge with the dispute reference, escaped', async () => {
    const file = path.resolve('src/views/admin/invoices/_dispute-badge.ejs');
    const html = await ejs.renderFile(file, {
      dispute: describeDispute({ ...base, disputeStatus: 'lost', chargebackMinor: 500, disputeReference: '<x>' }),
    });
    expect(html).toContain('badge badge--negative');
    expect(html).toContain('Disputed: lost, €5.00 charged back');
    expect(html).toContain('&lt;x&gt;');
    expect((await ejs.renderFile(file, { dispute: null })).trim()).toBe('');
  });
});
