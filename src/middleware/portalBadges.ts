/**
 * Topbar badge counts that every portal page needs (PRD §5.2) — not just the
 * dashboard — so this runs once per request rather than being threaded
 * through each controller individually.
 */
import type { Request, Response, NextFunction } from 'express';
import { countUnreadForStudentUser } from '../models/message.model.js';
import { prisma } from '../config/database.js';

export async function attachPortalBadges(req: Request, res: Response, next: NextFunction): Promise<void> {
  const userId = req.currentUser!.id;
  // Two counts in parallel, keyed by user id: this runs on every portal
  // page, so it must not load the full student profile (6 queries) that the
  // page's own controller loads again anyway.
  const [unreadMessages, unreadNotifications] = await Promise.all([
    countUnreadForStudentUser(userId),
    prisma.notification.count({ where: { userId, channel: 'IN_APP', readAt: null } }),
  ]);
  res.locals.unreadMessageCount = unreadMessages;
  res.locals.unreadNotificationCount = unreadNotifications;
  next();
}
