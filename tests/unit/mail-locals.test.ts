import { describe, it, expect, vi, beforeEach } from 'vitest';

const renderFile = vi.hoisted(() => vi.fn(() => Promise.resolve('<p>hi</p>')));
vi.mock('ejs', () => ({ default: { renderFile }, renderFile }));

beforeEach(() => {
  vi.resetModules();
  renderFile.mockClear();
});

async function sendWith(address: string | undefined) {
  if (address === undefined) delete process.env.COMPANY_ADDRESS;
  else process.env.COMPANY_ADDRESS = address;
  const { mailService } = await import('../../src/services/mail.service.js');
  await mailService.send({ to: 'a@x.test', subject: 'S', template: 'generic', data: { title: 'T' } });
  return (renderFile.mock.calls[0] as unknown as [string, Record<string, unknown>])[1];
}

describe('locals every email template gets', () => {
  it('companyAddress from COMPANY_ADDRESS', async () => {
    const locals = await sendWith('Waylen Sp. z o.o., ul. Example 1, Warsaw, Poland');
    expect(locals).toMatchObject({ companyAddress: 'Waylen Sp. z o.o., ul. Example 1, Warsaw, Poland', title: 'T' });
  });

  it('companyAddress is an empty string when unset', async () => {
    expect((await sendWith(undefined)).companyAddress).toBe('');
  });
});
