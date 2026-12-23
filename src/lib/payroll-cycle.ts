import type { PayrollPeriod } from '@/types/payroll';

export function addCalendarMonths(
  year: number,
  month: number,
  delta: number
): { year: number; month: number } {
  let y = year;
  let m = month + delta;
  while (m < 1) {
    m += 12;
    y -= 1;
  }
  while (m > 12) {
    m -= 12;
    y += 1;
  }
  return { year: y, month: m };
}

export function periodSortKey(year: number, month: number): number {
  return year * 100 + month;
}

export function findPeriod(
  periods: PayrollPeriod[],
  month: number,
  year: number
): PayrollPeriod | undefined {
  return periods.find((p) => p.month === month && p.year === year);
}

/** Approved or archived months stay visible as history and cannot be edited. */
export function isPayrollMonthFrozen(
  periods: PayrollPeriod[],
  month: number,
  year: number
): boolean {
  const period = findPeriod(periods, month, year);
  return period?.status === 'approved' || period?.status === 'paid';
}

/**
 * Working attendance/OT cycle:
 * - newest draft/calculated folha, otherwise
 * - the month after the latest approved/archived folha, otherwise
 * - the calendar month.
 * Never more than one month ahead of the calendar month.
 */
export function getOpenAttendanceCycle(
  periods: PayrollPeriod[],
  now = new Date()
): { month: number; year: number } {
  const calendar = { year: now.getFullYear(), month: now.getMonth() + 1 };
  const maxOpen = addCalendarMonths(calendar.year, calendar.month, 1);

  const editable = periods
    .filter((p) => p.status === 'draft' || p.status === 'calculated')
    .sort((a, b) => periodSortKey(b.year, b.month) - periodSortKey(a.year, a.month));
  if (editable[0]) {
    return { month: editable[0].month, year: editable[0].year };
  }

  const closed = periods
    .filter((p) => p.status === 'approved' || p.status === 'paid')
    .sort((a, b) => periodSortKey(b.year, b.month) - periodSortKey(a.year, a.month));
  const next = closed[0]
    ? addCalendarMonths(closed[0].year, closed[0].month, 1)
    : calendar;

  if (periodSortKey(next.year, next.month) > periodSortKey(maxOpen.year, maxOpen.month)) {
    return maxOpen;
  }
  return next;
}

/** Local YYYY-MM-DD → payroll month, honouring the previous month cutoff. */
export function getTargetPayrollMonthForDate(
  dateStr: string,
  periods: PayrollPeriod[]
): { month: number; year: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const period = findPeriod(periods, month, year);

  if (period?.cutoffDate && dateStr > period.cutoffDate) {
    return addCalendarMonths(year, month, 1);
  }
  return { month, year };
}

export function dateBelongsToPayrollMonth(
  dateStr: string,
  month: number,
  year: number,
  periods: PayrollPeriod[]
): boolean {
  const target = getTargetPayrollMonthForDate(dateStr, periods);
  return !!target && target.month === month && target.year === year;
}
