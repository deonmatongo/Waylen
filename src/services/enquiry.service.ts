/**
 * CRM enquiries (PRD §5.4 — "every enquiry, consultation and student linked
 * together end-to-end").
 */
import type { EnquiryStatus, Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import { logger } from '../config/logger.js';
import { notificationService } from './notification.service.js';
import { ForbiddenError, NotFoundError } from '../utils/errors.js';
import { assertActiveStaff, assignedOrOwnStudentScope, type StaffViewer } from './staffAccess.service.js';

export interface CreateEnquiryInput {
  fullName: string;
  email: string;
  phone?: string;
  message?: string;
  source?: string;
  countryOfInterest?: string;
  opportunityId?: string;
}

export const enquiryService = {
  async create(input: CreateEnquiryInput) {
    const enquiry = await prisma.enquiry.create({
      data: {
        fullName: input.fullName,
        email: input.email.toLowerCase(),
        phone: input.phone ?? null,
        message: input.message ?? null,
        source: input.source ?? 'website',
        countryOfInterest: input.countryOfInterest ?? null,
        opportunityId: input.opportunityId ?? null,
        status: 'NEW',
      },
    });

    logger.info({ enquiryId: enquiry.id, source: enquiry.source }, 'Enquiry received');

    // No duty-counsellor queue exists yet, so every admin/super-admin is
    // notified — better an enquiry reaches more staff than none.
    const staff = await prisma.user.findMany({
      where: { role: { in: ['ADMIN_STAFF', 'SUPER_ADMIN'] }, status: 'ACTIVE' },
      select: { id: true },
    });

    await Promise.allSettled(
      staff.map((member) =>
        notificationService.dispatch({
          userId: member.id,
          event: 'enquiry.received',
          title: `New enquiry from ${enquiry.fullName}`,
          body: enquiry.message ?? undefined,
          actionUrl: `/admin/enquiries/${enquiry.id}`,
        }),
      ),
    );

    return enquiry;
  },

  async list(filters: {
    status?: EnquiryStatus;
    search?: string;
    assignedToId?: string;
    page?: number;
    perPage?: number;
    /** Caller's visibility limit — a counsellor sees only their own work. */
    viewer?: StaffViewer;
  } = {}) {
    const page = Math.max(1, filters.page ?? 1);
    const perPage = Math.min(100, filters.perPage ?? 25);

    // AND-ed rather than spread so no user-supplied filter can loosen it.
    const scope = filters.viewer ? assignedOrOwnStudentScope(filters.viewer).where : {};

    const where: Prisma.EnquiryWhereInput = {
      AND: [scope],
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.assignedToId ? { assignedToId: filters.assignedToId } : {}),
      ...(filters.search
        ? {
            OR: [
              { fullName: { contains: filters.search, mode: 'insensitive' as const } },
              { email: { contains: filters.search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      prisma.enquiry.findMany({
        where,
        include: {
          opportunity: { select: { title: true, slug: true } },
          studentProfile: { select: { reference: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      prisma.enquiry.count({ where }),
    ]);

    return { items, total, page, perPage, totalPages: Math.ceil(total / perPage) };
  },

  /**
   * Throws unless `viewer` may act on this enquiry. Admins always may; a
   * counsellor only when it is assigned to them or tied to one of their
   * students. Call before any read or write that takes an id from the client.
   */
  async assertCanAccess(id: string, viewer: StaffViewer): Promise<void> {
    const { unrestricted, where } = assignedOrOwnStudentScope(viewer);
    const found = await prisma.enquiry.findFirst({
      where: { AND: [{ id }, where] },
      select: { id: true },
    });
    if (found) return;
    if (!unrestricted && (await prisma.enquiry.count({ where: { id } })) > 0) {
      throw new ForbiddenError('This enquiry is not assigned to you.');
    }
    throw new NotFoundError('That enquiry could not be found.');
  },

  async findById(id: string, viewer?: StaffViewer) {
    if (viewer) await this.assertCanAccess(id, viewer);

    const enquiry = await prisma.enquiry.findUnique({
      where: { id },
      include: {
        opportunity: { select: { title: true, slug: true } },
        studentProfile: {
          select: { id: true, reference: true, user: { select: { fullName: true, email: true } } },
        },
      },
    });

    if (!enquiry) throw new NotFoundError('That enquiry could not be found.');
    return enquiry;
  },

  async updateStatus(
    id: string,
    options: { status: EnquiryStatus; staffNotes?: string; actorId: string },
  ) {
    return prisma.enquiry.update({
      where: { id },
      data: {
        status: options.status,
        ...(options.staffNotes ? { staffNotes: options.staffNotes } : {}),
        // Stamp the first time someone actually deals with it.
        ...(options.status !== 'NEW' ? { handledAt: new Date() } : {}),
      },
    });
  },

  async assign(id: string, assignedToId: string | null) {
    if (assignedToId) await assertActiveStaff(assignedToId);
    return prisma.enquiry.update({ where: { id }, data: { assignedToId } });
  },

  /**
   * Links an enquiry to the student account it became, closing the loop the
   * PRD asks for. Matched on email, which is how the same person shows up
   * twice.
   */
  async linkToStudent(email: string, studentProfileId: string): Promise<void> {
    await prisma.enquiry.updateMany({
      where: { email: email.toLowerCase(), studentProfileId: null },
      data: { studentProfileId, status: 'CONVERTED' },
    });
  },
};
