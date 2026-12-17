-- AlterTable: lease that makes "open a gateway checkout" atomic per invoice
ALTER TABLE "invoices" ADD COLUMN     "checkoutClaimedUntil" TIMESTAMP(3);

-- AlterTable: Stripe chargeback tracking
ALTER TABLE "payments" ADD COLUMN     "disputeStatus" TEXT,
ADD COLUMN     "disputeReference" TEXT,
ADD COLUMN     "chargebackMinor" INTEGER NOT NULL DEFAULT 0;
