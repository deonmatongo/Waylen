-- AlterEnum: new bookable appointment type. ADD VALUE is safe on a live table
-- (no rewrite); the value is not used in this same migration.
ALTER TYPE "AppointmentType" ADD VALUE 'DOCUMENT_REVIEW';
