/**
 * Salary History Analysis - Enterprise HR Decision Support
 * 
 * Provides comprehensive salary analysis across years for:
 * - Employee salary history
 * - Year-over-year comparisons
 * - HR decision support (termination, promotion, etc.)
 */

import type { PayrollEntry, PayrollPeriod } from '@/types/payroll';
import type { Employee } from '@/types/employee';
import type { 
  EmployeeSalaryHistory, 
  SalaryRecord, 
  SalaryComparison,
  PayrollHistorySummary 
} from '@/types/audit';
import { LABOR_LAW, calculate13thMonth } from '@/lib/angola-labor-law';

/**
 * Build complete salary history for an employee
 */
export function buildEmployeeSalaryHistory(
  employee: Employee,
  entries: PayrollEntry[],
  periods: PayrollPeriod[]
): EmployeeSalaryHistory {
  const employeeEntries = entries
    .filter(e => e.employeeId === employee.id)
    .map(entry => {
      const period = periods.find(p => p.id === entry.payrollPeriodId);
      return { entry, period };
    })
    .filter(({ period }) => period !== undefined)
    .sort((a, b) => {
      // Sort by year and month
      if (a.period!.year !== b.period!.year) return a.period!.year - b.period!.year;
      return a.period!.month - b.period!.month;
    });
  
  const records: SalaryRecord[] = employeeEntries.map(({ entry, period }) => ({
    periodId: period!.id,
    year: period!.year,
    month: period!.month,
    periodStatus: period!.status,
    baseSalary: entry.baseSalary,
    grossSalary: entry.grossSalary,
    netSalary: entry.netSalary,
    totalDeductions: entry.totalDeductions,
    overtime: (entry.overtimeNormal || 0) + (entry.overtimeNight || 0) + (entry.overtimeHoliday || 0),
    subsidies: (entry.thirteenthMonth || 0) + (entry.holidaySubsidy || 0),
    absenceDeduction: entry.absenceDeduction || 0,
    irt: entry.irt,
    inss: entry.inssEmployee,
    calculatedAt: period!.processedAt,
    approvedAt: period!.approvedAt,
    paidAt: period!.paidAt,
  }));
  
  // Calculate aggregated stats
  const totalEarnings = records.reduce((sum, r) => sum + r.grossSalary, 0);
  const totalDeductions = records.reduce((sum, r) => sum + r.totalDeductions, 0);
  const totalNetPaid = records.reduce((sum, r) => sum + r.netSalary, 0);
  const monthsWorked = records.length;
  const averageMonthlySalary = monthsWorked > 0 ? totalNetPaid / monthsWorked : 0;
  
  return {
    employeeId: employee.id,
    employeeName: `${employee.firstName} ${employee.lastName}`,
    hireDate: employee.hireDate,
    currentSalary: employee.baseSalary,
    records,
    totalEarnings,
    totalDeductions,
    totalNetPaid,
    averageMonthlySalary,
    monthsWorked,
  };
}

/**
 * Build year-over-year salary comparison for an employee
 */
export function buildSalaryComparisonForEmployee(
  employee: Employee,
  entries: PayrollEntry[],
  periods: PayrollPeriod[]
): SalaryComparison {
  const history = buildEmployeeSalaryHistory(employee, entries, periods);
  
  // Group by year
  const yearMap = new Map<number, SalaryRecord[]>();
  history.records.forEach(record => {
    const existing = yearMap.get(record.year) || [];
    existing.push(record);
    yearMap.set(record.year, existing);
  });
  
  const years = Array.from(yearMap.entries())
    .map(([year, records]) => ({
      year,
      totalGross: records.reduce((sum, r) => sum + r.grossSalary, 0),
      totalNet: records.reduce((sum, r) => sum + r.netSalary, 0),
      averageMonthly: records.reduce((sum, r) => sum + r.netSalary, 0) / records.length,
      monthsWorked: records.length,
    }))
    .sort((a, b) => a.year - b.year);
  
  // Calculate growth
  let salaryGrowthPercent: number | undefined;
  let netGrowthPercent: number | undefined;
  
  if (years.length >= 2) {
    const firstYear = years[0];
    const lastYear = years[years.length - 1];
    
    if (firstYear.averageMonthly > 0) {
      salaryGrowthPercent = ((lastYear.averageMonthly - firstYear.averageMonthly) / firstYear.averageMonthly) * 100;
    }
    if (firstYear.totalNet > 0) {
      netGrowthPercent = ((lastYear.totalNet - firstYear.totalNet) / firstYear.totalNet) * 100;
    }
  }
  
  return {
    employeeId: employee.id,
    employeeName: `${employee.firstName} ${employee.lastName}`,
    years,
    salaryGrowthPercent,
    netGrowthPercent,
  };
}

/**
 * Build year-over-year salary comparison for ALL employees
 */
export function buildSalaryComparison(
  employees: Employee[],
  entries: PayrollEntry[],
  periods: PayrollPeriod[],
  focusYear?: number
): SalaryComparison[] {
  return employees.map(emp => buildSalaryComparisonForEmployee(emp, entries, periods));
}

/**
 * Build overall payroll history summary
 */
export function buildPayrollHistorySummary(
  periods: PayrollPeriod[],
  entries: PayrollEntry[]
): PayrollHistorySummary {
  // Only count approved or paid periods for history
  const historicalPeriods = periods.filter(p => p.status === 'approved' || p.status === 'paid');
  
  const totalPeriodsProcessed = historicalPeriods.length;
  const totalEmployeesPaid = new Set(entries.filter(e => {
    const period = periods.find(p => p.id === e.payrollPeriodId);
    return period && (period.status === 'approved' || period.status === 'paid');
  }).map(e => e.employeeId)).size;
  
  const historicalEntries = entries.filter(e => {
    const period = periods.find(p => p.id === e.payrollPeriodId);
    return period && (period.status === 'approved' || period.status === 'paid');
  });
  
  const totalGrossPaid = historicalEntries.reduce((sum, e) => sum + e.grossSalary, 0);
  const totalNetPaid = historicalEntries.reduce((sum, e) => sum + e.netSalary, 0);
  const totalDeductionsCollected = historicalEntries.reduce((sum, e) => sum + e.totalDeductions, 0);
  
  // Group by year
  const yearMap = new Map<number, {
    periods: Set<string>;
    employees: Set<string>;
    gross: number;
    net: number;
    deductions: number;
  }>();
  
  historicalEntries.forEach(entry => {
    const period = periods.find(p => p.id === entry.payrollPeriodId);
    if (!period) return;
    
    const yearData = yearMap.get(period.year) || {
      periods: new Set(),
      employees: new Set(),
      gross: 0,
      net: 0,
      deductions: 0,
    };
    
    yearData.periods.add(period.id);
    yearData.employees.add(entry.employeeId);
    yearData.gross += entry.grossSalary;
    yearData.net += entry.netSalary;
    yearData.deductions += entry.totalDeductions;
    
    yearMap.set(period.year, yearData);
  });
  
  const byYear = Array.from(yearMap.entries())
    .map(([year, data]) => ({
      year,
      periodsCount: data.periods.size,
      employeesCount: data.employees.size,
      totalGross: data.gross,
      totalNet: data.net,
      totalDeductions: data.deductions,
    }))
    .sort((a, b) => b.year - a.year); // Newest first
  
  // Recent periods
  const recentPeriods = [...historicalPeriods]
    .sort((a, b) => {
      if (a.year !== b.year) return b.year - a.year;
      return b.month - a.month;
    })
    .slice(0, 12)
    .map(p => ({
      id: p.id,
      year: p.year,
      month: p.month,
      status: p.status,
      totalGross: p.totalGross,
      totalNet: p.totalNet,
      employeeCount: entries.filter(e => e.payrollPeriodId === p.id).length,
      approvedAt: p.approvedAt,
    }));
  
  return {
    totalPeriodsProcessed,
    totalEmployeesPaid,
    totalGrossPaid,
    totalNetPaid,
    totalDeductionsCollected,
    byYear,
    recentPeriods,
  };
}

/**
 * Get all employees with their salary comparisons for HR dashboard
 * @deprecated Use buildSalaryComparison instead
 */
export function getAllEmployeeSalaryComparisons(
  employees: Employee[],
  entries: PayrollEntry[],
  periods: PayrollPeriod[]
): SalaryComparison[] {
  return employees.map(emp => buildSalaryComparisonForEmployee(emp, entries, periods));
}

function parseYmd(value: string | undefined | null): { y: number; m: number; d: number } | null {
  if (!value) return null;
  const match = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return { y, m, d };
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

/** Lei 12/23: only complete calendar months count for proportional credits. */
export function completeMonthsUntil(
  startYmd: string,
  endYmd: string
): number {
  const start = parseYmd(startYmd);
  const end = parseYmd(endYmd);
  if (!start || !end) return 0;
  if (
    end.y < start.y ||
    (end.y === start.y && end.m < start.m) ||
    (end.y === start.y && end.m === start.m && end.d < start.d)
  ) {
    return 0;
  }

  let year = start.y;
  let month = start.m;
  if (start.d !== 1) {
    month += 1;
    if (month === 13) {
      year += 1;
      month = 1;
    }
  }

  let count = 0;
  while (year < end.y || (year === end.y && month <= end.m)) {
    const monthFinished =
      end.y > year ||
      (end.y === year && end.m > month) ||
      (end.y === year && end.m === month && end.d >= lastDayOfMonth(year, month));
    if (!monthFinished) break;
    count += 1;
    month += 1;
    if (month === 13) {
      year += 1;
      month = 1;
    }
  }
  return count;
}

/** Lei 12/23 art. 311.º: fractions of 3 months or more count as a full year. */
export function yearsOfServiceAt(hireDate: string, terminationDate: string): number {
  const hire = parseYmd(hireDate);
  const term = parseYmd(terminationDate);
  if (!hire || !term) return 0;

  let years = term.y - hire.y;
  let months = term.m - hire.m;
  let days = term.d - hire.d;
  if (days < 0) months -= 1;
  if (months < 0) {
    years -= 1;
    months += 12;
  }
  if (years < 0) return 0;
  return months >= 3 ? years + 1 : years;
}

function subsidyAlreadyPaid(
  employeeId: string,
  entries: PayrollEntry[],
  periods: PayrollPeriod[],
  year: number,
  field: 'holidaySubsidy' | 'thirteenthMonth'
): boolean {
  const periodIds = new Set(periods.filter((p) => p.year === year).map((p) => p.id));
  return entries.some(
    (entry) =>
      entry.employeeId === employeeId &&
      periodIds.has(entry.payrollPeriodId) &&
      (entry[field] || 0) > 0
  );
}

function dismissalCompensation(baseSalary: number, yearsOfService: number): number {
  if (yearsOfService <= 0) return 0;
  if (yearsOfService <= 5) return Math.round(yearsOfService * baseSalary);
  const firstFiveYears = 5 * baseSalary;
  const remainingYears = (yearsOfService - 5) * baseSalary * 0.5;
  return Math.round(firstFiveYears + remainingYears);
}

/**
 * Calculate termination package for employee
 * Lei n.º 12/23: arts. 212.º, 238.º, 286.º, 308.º and 311.º
 */
export function calculateTerminationPackage(
  employee: Employee,
  entries: PayrollEntry[],
  periods: PayrollPeriod[],
  terminationDateStr: string = new Date().toISOString().split('T')[0],
  terminationReason: 'voluntary' | 'dismissal' | 'contract_end' | 'retirement' | 'mutual_agreement' = 'voluntary',
  unusedLeaveDays: number = 0
): {
  yearsOfService: number;
  monthsWorked: number;
  averageSalary: number;
  severancePay: number;
  proportionalLeave: number;
  proportional13th: number;
  proportionalHolidaySubsidy: number;
  noticePeriodDays: number;
  noticeCompensation: number;
  unusedLeaveCompensation: number;
  totalPackage: number;
} {
  const history = buildEmployeeSalaryHistory(employee, entries, periods);
  const hireYmd = (employee.hireDate || '').slice(0, 10);
  const termYmd = (terminationDateStr || '').slice(0, 10);
  const hire = parseYmd(hireYmd);
  const term = parseYmd(termYmd);

  const yearsOfService = yearsOfServiceAt(hireYmd, termYmd);
  const monthsWorked = completeMonthsUntil(hireYmd, termYmd);
  const averageSalary = history.averageMonthlySalary || employee.baseSalary;
  const baseSalary = employee.baseSalary || 0;
  const dailyRate = baseSalary / 22;

  // Art. 212.º: 2 working days per complete month.
  // After the admission year, count from 1 January. In the admission year, count from hire.
  const leaveStart =
    hire && term && hire.y < term.y
      ? `${term.y}-01-01`
      : hireYmd;
  const completeMonthsThisYear = completeMonthsUntil(leaveStart, termYmd);
  const proportionalLeaveDays = 2 * completeMonthsThisYear;
  const proportionalLeave = Math.round(proportionalLeaveDays * dailyRate);

  // Art. 238.º: Natal and holiday subsidy are 50% of base, proportional to complete months.
  const natalStart =
    hire && term && hire.y < term.y
      ? `${term.y}-01-01`
      : hireYmd;
  const completeMonthsForSubsidy = completeMonthsUntil(natalStart, termYmd);
  const natalAlreadyPaid = term
    ? subsidyAlreadyPaid(employee.id, entries, periods, term.y, 'thirteenthMonth')
    : false;
  const holidayAlreadyPaid = term
    ? subsidyAlreadyPaid(employee.id, entries, periods, term.y, 'holidaySubsidy')
    : false;

  const proportional13th = natalAlreadyPaid
    ? 0
    : calculate13thMonth(baseSalary, completeMonthsForSubsidy);

  const annualHolidaySubsidy =
    employee.holidaySubsidy && employee.holidaySubsidy > 0
      ? employee.holidaySubsidy
      : Math.round(baseSalary * LABOR_LAW.HOLIDAY_SUBSIDY.RATE);
  const proportionalHolidaySubsidy = holidayAlreadyPaid
    ? 0
    : Math.round((annualHolidaySubsidy * completeMonthsForSubsidy) / 12);

  // Art. 286.º: 30 days notice. Pay in lieu equals those 30 days of salary.
  const noticePeriodDays = 30;
  const noticeCompensation = terminationReason === 'dismissal' ? Math.round(baseSalary) : 0;

  // Art. 308.º applies to dismissal for objective cause. Other exits keep only the credits.
  const severancePay =
    terminationReason === 'dismissal' ? dismissalCompensation(baseSalary, yearsOfService) : 0;

  // Art. 212.º n.º 1: vested unused leave, entered by HR.
  const unusedLeaveCompensation = Math.round(Math.max(0, unusedLeaveDays) * dailyRate);

  const totalPackage =
    severancePay +
    proportionalLeave +
    proportional13th +
    proportionalHolidaySubsidy +
    noticeCompensation +
    unusedLeaveCompensation;

  return {
    yearsOfService,
    monthsWorked,
    averageSalary,
    severancePay,
    proportionalLeave,
    proportional13th,
    proportionalHolidaySubsidy,
    noticePeriodDays,
    noticeCompensation,
    unusedLeaveCompensation,
    totalPackage,
  };
}
