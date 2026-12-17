/**
 * Admin list searches must be case-insensitive: Prisma `contains` on Postgres
 * is case-sensitive unless `mode: 'insensitive'` is set.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const findMany = vi.fn(() => Promise.resolve([]));
const count = vi.fn(() => Promise.resolve(0));
const model = { findMany, count };

vi.mock('../../src/config/database.js', () => ({
  prisma: { studentProfile: model, enquiry: model, supportTicket: model, opportunity: model },
}));

/** Every `{ contains }` filter anywhere in a where clause. */
function containsFilters(where: unknown): Array<{ contains: string; mode?: string }> {
  const out: Array<{ contains: string; mode?: string }> = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (node && typeof node === 'object') {
      if ('contains' in node) out.push(node as { contains: string; mode?: string });
      Object.values(node).forEach(visit);
    }
  };
  visit(where);
  return out;
}

function lastWhere(): unknown {
  return (findMany.mock.calls.at(-1) as unknown as [{ where: unknown }])[0].where;
}

beforeEach(() => {
  findMany.mockClear();
});

describe('case-insensitive admin search', () => {
  it('students: reference, full name and email', async () => {
    const { listStudents } = await import('../../src/models/student.model.js');
    await listStudents({}, { search: 'MaRy' });
    const filters = containsFilters(lastWhere());
    expect(filters).toHaveLength(3);
    expect(filters.every((f) => f.contains === 'MaRy' && f.mode === 'insensitive')).toBe(true);
  });

  it('enquiries and support tickets', async () => {
    const { enquiryService } = await import('../../src/services/enquiry.service.js');
    await enquiryService.list({ search: 'x' });
    expect(containsFilters(lastWhere()).every((f) => f.mode === 'insensitive')).toBe(true);
    expect(containsFilters(lastWhere())).toHaveLength(2);

    const { supportService } = await import('../../src/services/support.service.js');
    await supportService.list({ search: 'x' });
    expect(containsFilters(lastWhere()).every((f) => f.mode === 'insensitive')).toBe(true);
    expect(containsFilters(lastWhere())).toHaveLength(2);
  });
});
