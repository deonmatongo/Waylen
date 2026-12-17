import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';

beforeAll(() => {
  process.env.FLUTTERWAVE_SECRET_KEY = 'FLWSECK_TEST-0000000000000000000000000000-X';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Flutterwave client meta round-trip', () => {
  it('sends the invoice id in checkout meta', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ status: 'success', data: { link: 'https://pay.example/x' } }))),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { createFlutterwaveCheckoutSession } = await import('../../src/services/payments/flutterwave.client.js');
    await createFlutterwaveCheckoutSession({
      invoiceId: 'inv_1',
      invoiceNumber: 'INV-1',
      amountMinor: 1000,
      currency: 'NGN',
      studentEmail: 's@example.test',
      studentName: 'S',
    });
    const init = (fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1];
    const body = JSON.parse(init.body) as {
      meta: Record<string, string>;
    };
    expect(body.meta).toMatchObject({ invoiceId: 'inv_1' });
  });

  it('reads the invoice id back from the verify response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              status: 'success',
              data: { status: 'successful', tx_ref: 'wyl_fw_1', amount: 10, currency: 'NGN', meta: { invoiceId: 'inv_1' } },
            }),
          ),
        ),
      ),
    );
    const { verifyFlutterwaveTransaction, metaInvoiceId } = await import(
      '../../src/services/payments/flutterwave.client.js'
    );
    await expect(verifyFlutterwaveTransaction(5)).resolves.toMatchObject({ invoiceId: 'inv_1', txRef: 'wyl_fw_1' });
    expect(metaInvoiceId(null)).toBeUndefined();
    expect(metaInvoiceId({ invoiceId: 42 })).toBeUndefined();
  });
});
