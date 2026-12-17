import { describe, it, expect } from 'vitest';
import { paymentConfigIssues } from '../../src/config/env.js';

const keys = (issues: ReturnType<typeof paymentConfigIssues>) => issues.map(([key]) => key);

describe('production payment config', () => {
  it('has no requirements when payments are off', () => {
    expect(paymentConfigIssues({ FEATURE_PAYMENTS: false, STRIPE_SECRET_KEY: 'sk_live_x' })).toEqual([]);
  });

  it('requires at least one gateway', () => {
    expect(keys(paymentConfigIssues({ FEATURE_PAYMENTS: true }))).toEqual(['FEATURE_PAYMENTS']);
  });

  it('requires STRIPE_WEBHOOK_SECRET with STRIPE_SECRET_KEY', () => {
    expect(keys(paymentConfigIssues({ FEATURE_PAYMENTS: true, STRIPE_SECRET_KEY: 'sk_live_x' }))).toEqual([
      'STRIPE_WEBHOOK_SECRET',
    ]);
    expect(
      paymentConfigIssues({ FEATURE_PAYMENTS: true, STRIPE_SECRET_KEY: 'sk', STRIPE_WEBHOOK_SECRET: 'whsec' }),
    ).toEqual([]);
  });

  it('requires FLUTTERWAVE_WEBHOOK_HASH with FLUTTERWAVE_SECRET_KEY, and it must not be the API secret', () => {
    expect(keys(paymentConfigIssues({ FEATURE_PAYMENTS: true, FLUTTERWAVE_SECRET_KEY: 'FLWSECK-x' }))).toEqual([
      'FLUTTERWAVE_WEBHOOK_HASH',
    ]);
    expect(
      keys(
        paymentConfigIssues({
          FEATURE_PAYMENTS: true,
          FLUTTERWAVE_SECRET_KEY: 'FLWSECK-x',
          FLUTTERWAVE_WEBHOOK_HASH: 'FLWSECK-x',
        }),
      ),
    ).toEqual(['FLUTTERWAVE_WEBHOOK_HASH']);
    expect(
      paymentConfigIssues({ FEATURE_PAYMENTS: true, FLUTTERWAVE_SECRET_KEY: 'FLWSECK-x', FLUTTERWAVE_WEBHOOK_HASH: 'h' }),
    ).toEqual([]);
  });

  it('Paystack needs no separate webhook secret (it signs with the API secret)', () => {
    expect(paymentConfigIssues({ FEATURE_PAYMENTS: true, PAYSTACK_SECRET_KEY: 'sk_live_p' })).toEqual([]);
  });
});
