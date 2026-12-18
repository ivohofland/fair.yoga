import { describe, it, expect, afterAll } from 'vitest';
import { createPrismaClient } from '@/lib/prisma-client';
import { hhmmToTime } from '@/lib/time-of-day';
import { uniqueSuffix } from '../helpers';
import { createClassFixture, createStudioClassFixture } from '../class-fixtures';

const prisma = createPrismaClient();
const suffix = `sub-schema-${uniqueSuffix()}`;
const teacherIds: string[] = [];

afterAll(async () => {
  await prisma.calendarEntry.deleteMany({ where: { teacherId: { in: teacherIds } } });
  await prisma.teacher.deleteMany({ where: { id: { in: teacherIds } } });
  await prisma.account.deleteMany({ where: { email: { startsWith: suffix } } });
  await prisma.$disconnect();
});

let counter = 0;

/** A teacher per entry, so no two fixtures can meet in the slot constraint. */
async function makeEntry(kind: 'regular' | 'studio'): Promise<{ entryId: string; classId: string }> {
  const tag = `${suffix}-${counter++}`;
  const teacher = await prisma.teacher.create({
    data: {
      firstName: 'Sub', lastName: 'Schema', email: `${tag}@test.local`, bio: 'Substitute schema fixture',
      pageSlug: tag, account: { create: { email: `${tag}@test.local` } },
    },
  });
  teacherIds.push(teacher.id);
  const calendar = {
    teacherId: teacher.id, classType: `Sub ${tag}`, date: new Date(Date.UTC(2027, 0, 5)),
    startTime: hhmmToTime('09:00'), durationMinutes: 60,
  };
  if (kind === 'studio') {
    const sc = await createStudioClassFixture(prisma, { ...calendar, location: 'Somewhere', hourlyRate: 40 });
    return { entryId: sc.calendarEntry.id, classId: sc.id };
  }
  const cls = await createClassFixture(prisma, {
    ...calendar, format: 'online', roomCost: 0, minRate: 10, targetRate: 20, minStudents: 1, maxStudents: 10,
    status: 'open',
  });
  return { entryId: cls.calendarEntry.id, classId: cls.id };
}

describe('substitute columns (#986)', () => {
  it('a fresh entry has no substitute and a fresh class no paid tick', async () => {
    const { entryId, classId } = await makeEntry('regular');
    const entry = await prisma.calendarEntry.findUniqueOrThrow({ where: { id: entryId } });
    const cls = await prisma.class.findUniqueOrThrow({ where: { id: classId } });
    expect(entry.substituteName).toBeNull();
    expect(cls.substitutePaidAt).toBeNull();
  });

  it.each(['regular', 'studio'] as const)('accepts a name alone and a cancellation alone on a %s entry', async (kind) => {
    const named = await makeEntry(kind);
    const updated = await prisma.calendarEntry.update({ where: { id: named.entryId }, data: { substituteName: 'Anna' } });
    expect(updated.substituteName).toBe('Anna');

    const cancelled = await makeEntry(kind);
    const off = await prisma.calendarEntry.update({ where: { id: cancelled.entryId }, data: { cancelledAt: new Date() } });
    expect(off.cancelledAt).not.toBeNull();
  });

  it.each(['regular', 'studio'] as const)('refuses a %s entry both cancelled and substituted, with the named CHECK', async (kind) => {
    const { entryId } = await makeEntry(kind);
    await expect(
      prisma.calendarEntry.update({ where: { id: entryId }, data: { cancelledAt: new Date(), substituteName: 'Anna' } }),
    ).rejects.toThrow(/CalendarEntry_not_cancelled_and_substituted/);
  });

  it.each(['regular', 'studio'] as const)('refuses naming an already cancelled %s entry', async (kind) => {
    const { entryId } = await makeEntry(kind);
    await prisma.calendarEntry.update({ where: { id: entryId }, data: { cancelledAt: new Date() } });
    await expect(
      prisma.calendarEntry.update({ where: { id: entryId }, data: { substituteName: 'Anna' } }),
    ).rejects.toThrow(/CalendarEntry_not_cancelled_and_substituted/);
  });
});
