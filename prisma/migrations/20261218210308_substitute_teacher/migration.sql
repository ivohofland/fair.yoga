-- AlterTable
ALTER TABLE "CalendarEntry" ADD COLUMN     "substituteName" TEXT;

-- AlterTable
ALTER TABLE "Class" ADD COLUMN     "substitutePaidAt" TIMESTAMP(3);

-- Hand-authored: Prisma cannot express a CHECK. docs/data-model.md
-- (CalendarEntry, Substitute).
ALTER TABLE "CalendarEntry" ADD CONSTRAINT "CalendarEntry_not_cancelled_and_substituted"
  CHECK ("cancelledAt" IS NULL OR "substituteName" IS NULL);
