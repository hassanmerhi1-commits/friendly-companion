import { create } from 'zustand';
import type { PayrollPeriod, PayrollEntry, PayrollSummary } from '@/types/payroll';
import type { Employee } from '@/types/employee';
import { calculatePayroll, calculateAbsenceDeduction, calculateOvertime, calculateHourlyRate, calculateChristmasSubsidyForYear } from '@/lib/angola-labor-law';
import { buildPayrollLeaveNotes, leaveNotesAreEqual } from '@/lib/absence-utils';
import {
  applySalaryAdvanceFifoForPeriod,
  isDeductionBlockedByStartPeriod,
} from '@/lib/salary-advance-scheduling';
import {
  calculateBulkAttendanceDeduction,
  calculateFullMonthlySalary,
  useBulkAttendanceStore,
} from '@/stores/bulk-attendance-store';
import { useDailyAttendanceStore } from '@/stores/daily-attendance-store';
import { useOvertimeRegisterStore } from '@/stores/overtime-register-store';
import { buildBulkEntriesForPayrollMonth } from '@/lib/daily-attendance-aggregate';
import { netAfterExtraDeductions, clampNetSalary } from '@/lib/payroll-payout';
import {
  allocateOneOffDebtDiscount,
  getDeductionsEligibleForOneOffDebt,
} from '@/lib/one-off-debt-discount';
import { getCalendarMonthBounds, todayLocalYmd } from '@/lib/local-date';
import { addCalendarMonths } from '@/lib/payroll-cycle';
import { liveGetAll, liveInsert, liveUpdate, liveDelete, onTableSync, onDataChange } from '@/lib/db-live';
import { useEmployeeStore } from '@/stores/employee-store';
import { useAbsenceStore } from '@/stores/absence-store';


interface PayrollState {
  periods: PayrollPeriod[];
  entries: PayrollEntry[];
  isLoaded: boolean;

  loadPayroll: () => Promise<void>;
  /** Fix stored leave_notes on payroll entries when absences have ended. */
  reconcilePayrollLeaveNotes: () => Promise<number>;

  createPeriod: (year: number, month: number) => Promise<PayrollPeriod>;
  getPeriod: (id: string) => PayrollPeriod | undefined;
  getCurrentPeriod: () => PayrollPeriod | undefined;
  updatePeriodStatus: (id: string, status: PayrollPeriod['status']) => Promise<void>;

  generateEntriesForPeriod: (periodId: string, employees: Employee[], holidayRecords?: { employeeId: string; year: number; holidayMonth?: number; subsidyPaidInMonth?: number }[], absenceStore?: any, deductionStore?: any, bulkAttendanceStore?: any, overtimeRegisterStore?: any) => Promise<void>;
  toggle13thMonth: (entryId: string, monthsWorked: number) => Promise<void>;
  toggleHolidaySubsidy: (entryId: string) => Promise<void>;
  updateEntry: (id: string, data: Partial<PayrollEntry>) => Promise<void>;
  getEntriesForPeriod: (periodId: string) => PayrollEntry[];
  recalculateEntry: (id: string) => Promise<void>;
  recalculateAllEntries: () => Promise<number>;
  removeEntriesForEmployee: (employeeId: string) => Promise<void>;

  updateAbsences: (entryId: string, daysAbsent: number) => Promise<void>;
  updateOvertime: (entryId: string, hoursNormal: number, hoursNight: number, hoursHoliday: number) => Promise<void>;

  getPayrollSummary: (periodId: string) => PayrollSummary | null;

  calculatePeriod: (periodId: string) => Promise<void>;
  approvePeriod: (periodId: string) => Promise<void>;
  reopenPeriod: (periodId: string) => Promise<void>;
  markAsPaid: (periodId: string) => Promise<void>;
  
  // Attendance close/reopen - independent of payroll status
  closeAttendance: (month: number, year: number, cutoffDate?: string) => Promise<void>;
  reopenAttendance: (month: number, year: number) => Promise<void>;
  isAttendanceClosed: (month: number, year: number) => boolean;
  getAttendanceCutoff: (month: number, year: number) => string | undefined;
  
  // Archive system - closes month and clears active data
  archivePeriod: (periodId: string, deductionStore: any, absenceStore: any) => Promise<{ archivedDeductions: number; archivedAbsences: number; installmentsCarried: number }>;
  
  // Unarchive system - reverts archived/paid period back to approved status
  unarchivePeriod: (periodId: string) => Promise<void>;
}

function getPeriodDates(year: number, month: number) {
  return getCalendarMonthBounds(year, month);
}

function getFollowingMonth(month: number, year: number) {
  return month === 12
    ? { month: 1, year: year + 1 }
    : { month: month + 1, year };
}

/**
 * Rebuilds the two payroll months affected by adding, changing, or removing an
 * attendance cutoff. This also backfills daily marks that already existed
 * after the selected cutoff before the month was closed.
 */
async function rebuildDailyAttendanceAfterCutoffChange(
  month: number,
  year: number,
  periods: PayrollPeriod[]
): Promise<void> {
  const dailyStore = useDailyAttendanceStore.getState();
  const bulkStore = useBulkAttendanceStore.getState();
  const employeeStore = useEmployeeStore.getState();

  await dailyStore.loadRecords();
  if (!bulkStore.isLoaded) await bulkStore.loadEntries();
  if (!employeeStore.isLoaded) await employeeStore.loadEmployees();

  const monthPrefix = `${year}-${String(month).padStart(2, '0')}-`;
  const employeeIds = [
    ...new Set(
      useDailyAttendanceStore
        .getState()
        .records
        .filter((record) => record.date.startsWith(monthPrefix))
        .map((record) => record.employeeId)
    ),
  ];

  if (employeeIds.length === 0) return;

  const employees = useEmployeeStore.getState().employees;
  const following = getFollowingMonth(month, year);
  const sourceEntries = buildBulkEntriesForPayrollMonth(
    employeeIds,
    month,
    year,
    employees,
    periods,
    'Auto-aggregated after attendance cutoff change'
  );
  const followingEntries = buildBulkEntriesForPayrollMonth(
    employeeIds,
    following.month,
    following.year,
    employees,
    periods,
    'Auto-aggregated after attendance cutoff change'
  );

  const entriesToSave = [...sourceEntries, ...followingEntries].filter((entry) => {
    const hasAggregatedValue =
      entry.absenceDays > 0 ||
      entry.justifiedAbsenceDays > 0 ||
      entry.delayHours > 0;
    if (hasAggregatedValue) return true;

    // A zero rebuild may clear a previous automatic carry-forward, but must
    // never erase a manually entered bulk record in the destination month.
    const existing = useBulkAttendanceStore
      .getState()
      .getEntryForEmployee(entry.employeeId, entry.month, entry.year);
    return existing?.notes?.startsWith('Auto-aggregated') ?? false;
  });

  if (entriesToSave.length === 0) return;

  await useBulkAttendanceStore
    .getState()
    .saveBulkEntries(entriesToSave);
}

// Map DB row -> PayrollPeriod
function mapDbRowToPeriod(row: any): PayrollPeriod {
  return {
    id: row.id,
    year: row.year,
    month: row.month,
    startDate: row.start_date || '',
    endDate: row.end_date || '',
    status: row.status || 'draft',
    periodType: row.type || 'monthly',
    totalGross: row.total_gross || 0,
    totalNet: row.total_net || 0,
    totalDeductions: row.total_deductions || 0,
    totalEmployerCosts: row.total_employer_costs || 0,
    employeeCount: 0,
    createdAt: row.created_at || '',
    processedAt: row.processed_at,
    approvedAt: row.approved_at,
    paidAt: row.paid_at,
    cutoffDate: row.cutoff_date,
  };
}

function mapPeriodToDbRow(p: PayrollPeriod): Record<string, any> {
  return {
    id: p.id,
    year: p.year,
    month: p.month,
    type: p.periodType,
    start_date: p.startDate,
    end_date: p.endDate,
    status: p.status,
    total_gross: p.totalGross,
    total_net: p.totalNet,
    total_deductions: p.totalDeductions,
    total_employer_costs: p.totalEmployerCosts,
    processed_at: p.processedAt || null,
    approved_at: p.approvedAt || null,
    paid_at: p.paidAt || null,
    cutoff_date: p.cutoffDate || null,
    notes: null,
    created_at: p.createdAt,
    updated_at: new Date().toISOString(),
  };
}

// Map DB row -> PayrollEntry (includes minimal employee data from DB for filtering)
function mapDbRowToEntry(row: any): PayrollEntry {
  // Create a minimal employee object from stored data for filtering purposes
  const storedEmployeeData = (row.employee_name || row.branch_id) ? {
    id: row.employee_id,
    firstName: row.employee_name?.split(' ')[0] || '',
    lastName: row.employee_name?.split(' ').slice(1).join(' ') || '',
    position: row.employee_position || '',
    department: row.employee_department || '',
    branchId: row.branch_id || '',
    contractType: row.contract_type || '',
  } as any : undefined;

  return {
    id: row.id,
    payrollPeriodId: row.period_id,
    employeeId: row.employee_id,
    employee: storedEmployeeData,
    baseSalary: row.base_salary || 0,
    mealAllowance: row.subsidy_alimentacao || 0,
    transportAllowance: row.subsidy_transporte || 0,
    otherAllowances: row.other_allowances || 0,
    familyAllowance: row.family_allowance || 0,
    monthlyBonus: row.monthly_bonus || 0,
    oneOffExtra: row.one_off_extra || 0,
    oneOffExtraNote: row.one_off_extra_note || undefined,
    oneOffDebtDiscount: row.one_off_debt_discount || 0,
    holidayBuyoutAmount: row.holiday_buyout_amount || 0,
    holidayBuyoutNote: row.holiday_buyout_note || undefined,
    overtimeNormal: row.overtime_normal || row.overtime_amount || 0,
    overtimeNight: row.overtime_night || 0,
    overtimeHoliday: row.overtime_holiday || 0,
    thirteenthMonth: row.subsidy_natal || 0,
    holidaySubsidy: row.subsidy_ferias || 0,
    grossSalary: row.gross_salary || 0,
    irt: row.irt || 0,
    inssEmployee: row.inss_employee || 0,
    absenceDeduction: row.absence_deduction || 0,
    loanDeduction: row.loan_deduction || 0,
    advanceDeduction: row.advance_deduction || 0,
    otherDeductions: row.other_deductions_amount || 0,
    deductionDetails: row.deduction_details || undefined,
    totalDeductions: row.total_deductions || 0,
    inssEmployer: row.inss_employer || 0,
    netSalary: row.net_salary || 0,
    totalEmployerCost: row.total_employer_cost || 0,
    status: (row.status as PayrollEntry['status']) || 'draft',
    overtimeHoursNormal: row.overtime_hours_normal || row.overtime_hours || 0,
    overtimeHoursNight: row.overtime_hours_night || 0,
    overtimeHoursHoliday: row.overtime_hours_holiday || 0,
    daysAbsent: row.absence_days || 0,
    paidEarly: row.paid_early === 1,
    paidEarlyAt: row.paid_early_at || undefined,
    paidEarlyAmount: row.paid_early_amount != null ? row.paid_early_amount : undefined,
    paidEarlyReason: row.paid_early_reason || undefined,
    paidEarlyAuthorizedBy: row.paid_early_authorized_by || undefined,
    paidEarlyPaymentMethod: row.paid_early_payment_method || undefined,
    leaveNotes: row.leave_notes || undefined,
    notes: row.notes || undefined,
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

function mapEntryToDbRow(e: PayrollEntry): Record<string, any> {
  return {
    id: e.id,
    period_id: e.payrollPeriodId,
    employee_id: e.employeeId,
    employee_name: e.employee?.firstName ? `${e.employee.firstName} ${e.employee.lastName}` : null,
    employee_position: e.employee?.position || null,
    employee_department: e.employee?.department || null,
    branch_id: e.employee?.branchId || null,
    contract_type: e.employee?.contractType || null,
    base_salary: e.baseSalary,
    gross_salary: e.grossSalary,
    net_salary: e.netSalary,
    irt: e.irt,
    inss_employee: e.inssEmployee,
    inss_employer: e.inssEmployer,
    total_deductions: e.totalDeductions,
    total_bonuses: 0,
    subsidy_alimentacao: e.mealAllowance,
    subsidy_transporte: e.transportAllowance,
    other_allowances: e.otherAllowances,
    subsidy_ferias: e.holidaySubsidy,
    subsidy_natal: e.thirteenthMonth,
    family_allowance: e.familyAllowance,
    monthly_bonus: e.monthlyBonus,
    one_off_extra: e.oneOffExtra || 0,
    one_off_extra_note: e.oneOffExtraNote || null,
    one_off_debt_discount: e.oneOffDebtDiscount || 0,
    holiday_buyout_amount: e.holidayBuyoutAmount || 0,
    holiday_buyout_note: e.holidayBuyoutNote || null,
    overtime_hours_normal: e.overtimeHoursNormal,
    overtime_hours_night: e.overtimeHoursNight,
    overtime_hours_holiday: e.overtimeHoursHoliday,
    overtime_normal: e.overtimeNormal,
    overtime_night: e.overtimeNight,
    overtime_holiday: e.overtimeHoliday,
    overtime_hours: e.overtimeHoursNormal + e.overtimeHoursNight + e.overtimeHoursHoliday,
    overtime_amount: e.overtimeNormal + e.overtimeNight + e.overtimeHoliday,
    absence_days: e.daysAbsent,
    absence_deduction: e.absenceDeduction,
    loan_deduction: e.loanDeduction,
    advance_deduction: e.advanceDeduction,
    other_deductions_amount: e.otherDeductions,
    deduction_details: e.deductionDetails || null,
    total_employer_cost: e.totalEmployerCost,
    paid_early: e.paidEarly ? 1 : 0,
    paid_early_at: e.paidEarlyAt || null,
    paid_early_amount: e.paidEarlyAmount ?? null,
    paid_early_reason: e.paidEarlyReason || null,
    paid_early_authorized_by: e.paidEarlyAuthorizedBy || null,
    paid_early_payment_method: e.paidEarlyPaymentMethod || null,
    leave_notes: e.leaveNotes || null,
    notes: e.notes || null,
    status: e.status,
    created_at: e.createdAt,
    updated_at: e.updatedAt,
  };
}

export const usePayrollStore = create<PayrollState>()((set, get) => ({
    periods: [],
    entries: [],
    isLoaded: false,

    loadPayroll: async () => {
      try {
        const periodRows = await liveGetAll<any>('payroll_periods');
        const entryRows = await liveGetAll<any>('payroll_entries');
        const periods = periodRows.map(mapDbRowToPeriod);
        const entries = entryRows.map(mapDbRowToEntry);

        // Repair UTC off-by-one on stored period bounds (once and forever).
        const repaired: typeof periods = [];
        for (const period of periods) {
          const bounds = getCalendarMonthBounds(period.year, period.month);
          if (period.startDate === bounds.startDate && period.endDate === bounds.endDate) {
            repaired.push(period);
            continue;
          }
          const fixed = { ...period, startDate: bounds.startDate, endDate: bounds.endDate };
          await liveUpdate('payroll_periods', period.id, {
            start_date: fixed.startDate,
            end_date: fixed.endDate,
            updated_at: new Date().toISOString(),
          });
          console.log(
            `[Payroll] Repaired period ${period.id} dates ${period.startDate}..${period.endDate} → ${fixed.startDate}..${fixed.endDate}`
          );
          repaired.push(fixed);
        }

        set({ periods: repaired, entries, isLoaded: true });
        console.log('[Payroll] Loaded', repaired.length, 'periods and', entries.length, 'entries from DB');
        void get().reconcilePayrollLeaveNotes();
      } catch (error) {
        console.error('[Payroll] Error loading:', error);
        set({ isLoaded: true });
      }
    },

    reconcilePayrollLeaveNotes: async () => {
      const { entries, periods, isLoaded } = get();
      const absenceState = useAbsenceStore.getState();
      if (!isLoaded || !absenceState.isLoaded) return 0;

      const { absences } = absenceState;
      let updated = 0;
      const patchedEntries: PayrollEntry[] = [];

      for (const entry of entries) {
        const period = periods.find((p) => p.id === entry.payrollPeriodId);
        if (!period) continue;

        const nextNotes = buildPayrollLeaveNotes(
          entry.employeeId,
          period.year,
          period.month,
          absences
        );

        if (!leaveNotesAreEqual(entry.leaveNotes, nextNotes)) {
          const now = new Date().toISOString();
          const updatedEntry: PayrollEntry = {
            ...entry,
            leaveNotes: nextNotes,
            updatedAt: now,
          };
          const { id: _, ...row } = mapEntryToDbRow(updatedEntry);
          await liveUpdate('payroll_entries', entry.id, row);
          patchedEntries.push(updatedEntry);
          updated++;
        }
      }

      if (updated > 0) {
        const patchById = new Map(patchedEntries.map((e) => [e.id, e]));
        set((state) => ({
          entries: state.entries.map((e) => patchById.get(e.id) ?? e),
        }));
        console.log('[Payroll] Reconciled leave_notes on', updated, 'entries (ended licences marked as past)');
      }

      return updated;
    },

    createPeriod: async (year: number, month: number) => {
      const { startDate, endDate } = getPeriodDates(year, month);
      const now = new Date().toISOString();
      const newPeriod: PayrollPeriod = {
        id: `period-${year}-${month}`,
        year,
        month,
        startDate,
        endDate,
        status: 'draft',
        periodType: 'monthly',
        totalGross: 0,
        totalNet: 0,
        totalDeductions: 0,
        totalEmployerCosts: 0,
        employeeCount: 0,
        createdAt: now,
      };

      await liveInsert('payroll_periods', mapPeriodToDbRow(newPeriod));
      await get().loadPayroll();
      return newPeriod;
    },

    getPeriod: (id: string) => get().periods.find((p) => p.id === id),

    getCurrentPeriod: () => {
      const now = new Date();
      return get().periods.find((p) => p.year === now.getFullYear() && p.month === now.getMonth() + 1);
    },

    updatePeriodStatus: async (id: string, status: PayrollPeriod['status']) => {
      const now = new Date().toISOString();
      await liveUpdate('payroll_periods', id, { status, updated_at: now });
    },

    generateEntriesForPeriod: async (periodId, employees, holidayRecords, absenceStore?, deductionStore?, bulkAttendanceStore?, overtimeRegisterStore?) => {
      const period = get().getPeriod(periodId);
      if (!period) return;

      // PROTECTION: Do not regenerate paid periods.
      // Approved periods can be recalculated, but subsidy values are preserved from existing entries.
      if (period.status === 'paid') {
        console.log('[Payroll] Skipping generation - period is already', period.status);
        return;
      }

      // Always read the latest presence and overtime from DB before rebuilding the folha.
      if (bulkAttendanceStore?.loadEntries) {
        await bulkAttendanceStore.loadEntries();
      } else {
        await useBulkAttendanceStore.getState().loadEntries();
      }
      if (overtimeRegisterStore?.loadEntries) {
        await overtimeRegisterStore.loadEntries();
      }

      // Recalculate must not leave stale is_applied links from a prior draft/calculated run.
      if (
        deductionStore &&
        period.status !== 'approved' &&
        period.status !== 'paid'
      ) {
        const { prepareDeductionsForPayrollRecalc } = await import('./deduction-store');
        await prepareDeductionsForPayrollRecalc();
        await deductionStore.unapplyDeductionsFromPayroll(periodId);
      }

      const nextMonth = period.month === 12 ? 1 : period.month + 1;
      const nextMonthYear = period.month === 12 ? period.year + 1 : period.year;

      const employeesForSubsidy = new Set<string>();
      if (holidayRecords) {
        holidayRecords.forEach((r) => {
          if (r.holidayMonth === nextMonth && r.year === nextMonthYear && !r.subsidyPaidInMonth) {
            employeesForSubsidy.add(r.employeeId);
          }
        });
      }

      // Get existing entries directly from DB to avoid stale state issues
      const existingDbEntries = await liveGetAll<any>('payroll_entries');
      const existingForPeriod = existingDbEntries.filter((e: any) => e.period_id === periodId);

      console.log(
        '[Payroll] Generating entries for period',
        periodId,
        'employees:',
        employees.length,
        'existing entries for period:',
        existingForPeriod.length
      );

      // Extended type to track deduction IDs temporarily
      type EntryWithDeductionIds = PayrollEntry & { _deductionIds?: string[] };
      
      // Build entries sequentially to properly await async deduction updates
      const newEntries: EntryWithDeductionIds[] = [];
      
      // Active staff stay on the folha even when isRetired (INSS rate only — not "left company").
      // Skip hires after the period end so next-month admissions do not appear on this folha.
      for (const emp of employees.filter((e) => {
        if (e.status !== 'active') return false;
        if (e.hireDate && period.endDate && e.hireDate > period.endDate) return false;
        return true;
      })) {
          const existingEntry = existingForPeriod.find((e: any) => e.employee_id === emp.id);
          const preservedHolidaySubsidy = existingEntry?.subsidy_ferias || 0;
          const preserved13thMonth = existingEntry?.subsidy_natal || 0;
          const preservedOneOffExtra = existingEntry?.one_off_extra || 0;
          const preservedOneOffExtraNote = existingEntry?.one_off_extra_note || undefined;
          const preservedOneOffDebtDiscount = Number(existingEntry?.one_off_debt_discount || 0) || 0;
          const preservedHolidayBuyout = existingEntry?.holiday_buyout_amount || 0;
          const preservedHolidayBuyoutNote = existingEntry?.holiday_buyout_note || undefined;
          const preservedPaidEarly = existingEntry?.paid_early === 1;
          const preservedPaidEarlyAt = existingEntry?.paid_early_at || undefined;
          const preservedPaidEarlyAmount =
            existingEntry?.paid_early_amount != null ? existingEntry.paid_early_amount : undefined;
          const preservedPaidEarlyReason = existingEntry?.paid_early_reason || undefined;
          const preservedPaidEarlyAuthorizedBy = existingEntry?.paid_early_authorized_by || undefined;
          const preservedPaidEarlyPaymentMethod = existingEntry?.paid_early_payment_method || undefined;
          // Long rest / sick: só salário base — force benefits off even if profile was edited
          const basePayOnly = !!emp.basePayOnly;
          const mealForPay = basePayOnly ? 0 : emp.mealAllowance;
          const transportForPay = basePayOnly ? 0 : emp.transportAllowance;
          const otherAllowForPay = basePayOnly ? 0 : emp.otherAllowances;
          const familyForPay = basePayOnly ? 0 : (emp.familyAllowance || 0);

          // Bónus mensal vem sempre do perfil do funcionário (registo novo aparece na folha ao Calcular).
          const monthlyBonusForEntry = basePayOnly ? 0 : (emp.monthlyBonus || 0);

          const shouldPayHolidaySubsidy = !basePayOnly && employeesForSubsidy.has(emp.id);
          const holidaySubsidyAmount = basePayOnly
            ? 0
            : preservedHolidaySubsidy > 0
              ? preservedHolidaySubsidy
              : (shouldPayHolidaySubsidy ? (emp.holidaySubsidy || 0) : 0);

          // Calculate absence deduction from BULK ATTENDANCE (NEW - uses FULL salary including bonuses)
          let absenceDeduction = 0;
          let absenceDays = 0;
          let delayDeduction = 0;
          
          if (bulkAttendanceStore) {
            const bulkEntry = useBulkAttendanceStore
              .getState()
              .getEntryForEmployee(emp.id, period.month, period.year);
            if (bulkEntry) {
              // absenceDays = Faltas Injust. only; justifiedAbsenceDays are recorded but never deducted.
              // Do NOT subtract justified from absenceDays (that zeroed the Faltas column on Calcular).
              const unjustifiedDays = Math.max(0, bulkEntry.absenceDays || 0);
              absenceDays = unjustifiedDays;
              const fullSalary = calculateFullMonthlySalary({
                baseSalary: emp.baseSalary,
                mealAllowance: mealForPay,
                transportAllowance: transportForPay,
                familyAllowance: familyForPay,
                monthlyBonus: monthlyBonusForEntry,
                holidaySubsidy: holidaySubsidyAmount,
                otherAllowances: otherAllowForPay,
              });
              const bulkDeduction = calculateBulkAttendanceDeduction(
                fullSalary,
                unjustifiedDays,
                bulkEntry.delayHours || 0
              );
              absenceDeduction = bulkDeduction.absenceDeduction;
              delayDeduction = bulkDeduction.delayDeduction;
              console.log(
                `[Payroll] Bulk attendance for ${emp.firstName}: ${unjustifiedDays} unjustified days (${bulkEntry.justifiedAbsenceDays || 0} justified, no pay cut), ${bulkEntry.delayHours || 0}h delay = ${absenceDeduction + delayDeduction} Kz deduction`
              );
            }
          }
          // Fallback to legacy absence store if bulk attendance not provided
          else if (absenceStore) {
            // Month is 0-indexed for absence store
            const absenceInfo = absenceStore.getAbsenceDaysForEmployee(emp.id, period.month - 1, period.year);
            absenceDays = absenceInfo.unjustified;
            absenceDeduction = absenceStore.calculateDeductionForEmployee(emp.id, emp.baseSalary, period.month - 1, period.year);
          }
          
          // Licenças no período (maternidade, etc.) — active flag = still on leave at month end
          let leaveNotes: string | undefined;
          if (absenceStore) {
            leaveNotes = buildPayrollLeaveNotes(
              emp.id,
              period.year,
              period.month,
              absenceStore.absences ?? []
            );
            if (leaveNotes) {
              console.log(`[Payroll] Leave notes for ${emp.firstName}:`, leaveNotes);
            }
          }
          
          // Combine absence + delay deductions
          const totalAbsenceDeduction = absenceDeduction + delayDeduction;

          // OT hours from Attendance daily register (sum for period month/year)
          let overtimeHoursNormal = 0;
          let overtimeHoursNight = 0;
          let overtimeHoursHoliday = 0;
          if (overtimeRegisterStore?.getHoursForEmployeePeriod || overtimeRegisterStore?.loadEntries) {
            const ot = useOvertimeRegisterStore.getState().getHoursForEmployeePeriod(
              emp.id,
              period.month,
              period.year,
              get().periods
            );
            overtimeHoursNormal = ot?.hoursNormal || 0;
            overtimeHoursNight = ot?.hoursNight || 0;
            overtimeHoursHoliday = ot?.hoursHoliday || 0;
            if (overtimeHoursNormal + overtimeHoursNight + overtimeHoursHoliday > 0) {
              console.log(
                `[Payroll] OT register for ${emp.firstName}: N=${overtimeHoursNormal}h Night=${overtimeHoursNight}h Holiday=${overtimeHoursHoliday}h`
              );
            }
          }

          // December: Subsídio de Natal (art. 238.º) from base salary + hire date.
          // Other months keep a value already typed on the folha.
          // Base-pay-only staff never receive it.
          const thirteenthMonthValue = basePayOnly
            ? 0
            : period.month === 12
              ? calculateChristmasSubsidyForYear(
                  emp.baseSalary,
                  emp.hireDate,
                  period.year,
                  period.endDate
                )
              : preserved13thMonth > 0
                ? preserved13thMonth
                : 0;
          if (period.month === 12 && thirteenthMonthValue > 0) {
            console.log(
              `[Payroll] Subsídio de Natal for ${emp.firstName}: ${thirteenthMonthValue} Kz (hire ${emp.hireDate || 'n/a'})`
            );
          }

          // Calculate payroll FIRST so we know the net salary for warehouse loss cap
          const payrollResult = calculatePayroll({
            baseSalary: emp.baseSalary,
            mealAllowance: mealForPay,
            transportAllowance: transportForPay,
            otherAllowances: otherAllowForPay,
            familyAllowanceValue: familyForPay,
            overtimeHoursNormal,
            overtimeHoursNight,
            overtimeHoursHoliday,
            isRetired: emp.isRetired,
            isColaborador: emp.contractType === 'colaborador',
            include13thMonth: thirteenthMonthValue > 0,
            thirteenthMonthValue,
            includeHolidaySubsidy: holidaySubsidyAmount > 0,
            holidaySubsidyValue: holidaySubsidyAmount,
          });

          // === PRIORITY DEDUCTION SYSTEM ===
          // 1. All non-warehouse deductions (advances, loans, absences, disciplinary, other) are deducted first
          // 2. Warehouse losses are capped at 25% of the REMAINING salary after step 1
          let loanDeduction = 0;
          let advanceDeduction = 0;
          let otherDeductions = 0;
          const deductionBreakdown: {
            type: string;
            description: string;
            amount: number;
            deductionId: string;
            source?: string;
          }[] = [];

          // Collect eligible deductions into two groups: non-warehouse and warehouse
          let nonWarehouseEligible: { d: any; amount: number }[] = [];
          const warehouseCappedEligible: { d: any; amount: number }[] = [];
          const warehouseUncappedEligible: { d: any; amount: number }[] = [];

          if (deductionStore) {
            const all = deductionStore.getDeductionsByEmployee(emp.id) || [];
            const allPeriods = get().periods;
            
            for (const d of all) {
              // Skip fully paid deductions
              if (d.isFullyPaid) continue;
              
              const isForThisPeriod = d.payrollPeriodId === periodId;
              const isPending = !d.isApplied;
              
              // AUTO-CARRY: only from closed months (approved/paid) or orphaned links.
              // NEVER steal deductions still linked to another draft/calculated folha (e.g. June
              // still open while calculating July) — that re-applied June on the next month.
              let isAutoCarry = false;
              if (d.isApplied && d.payrollPeriodId && d.payrollPeriodId !== periodId) {
                const oldPeriod = allPeriods.find(p => p.id === d.payrollPeriodId);

                if (oldPeriod && (oldPeriod.status === 'draft' || oldPeriod.status === 'calculated')) {
                  console.log(
                    `[Payroll] Skipping deduction ${d.id}: still linked to open period ${d.payrollPeriodId} (${oldPeriod.status})`
                  );
                  continue;
                }

                // Stale link on approved/paid (or missing period): release only.
                // Installments are credited on APPROVE — never during calculate.
                isAutoCarry = true;
                await deductionStore.updateDeduction(d.id, {
                  isApplied: false,
                  payrollPeriodId: undefined,
                });
                console.log(
                  `[Payroll] Released deduction ${d.id} from closed/orphan period ${d.payrollPeriodId} (${oldPeriod?.status || 'missing'}) for ${periodId}`
                );
              }
              
              if (!isForThisPeriod && !isPending && !isAutoCarry) continue;

              // Basic time filter for pending deductions (don't pull future-dated items)
              if (isPending && !isAutoCarry && period.endDate && d.date && d.date > period.endDate) continue;

              // Optional: do not deduct before user-chosen first folha month
              if (isDeductionBlockedByStartPeriod(d, periodId, allPeriods)) continue;

              // d.amount is the monthly installment amount, but for the LAST installment
              // we must only deduct the remaining balance to avoid over-deduction
              const amount = Math.min(d.amount, d.remainingAmount > 0 ? d.remainingAmount : d.amount);

              // Warehouse: uncapped (user chose full/custom) vs 25% legal cap
              if (String(d.type || '').trim() === 'warehouse_loss') {
                if (d.ignoreWarehouseCap || d.ignore_warehouse_cap) {
                  warehouseUncappedEligible.push({ d, amount });
                } else {
                  warehouseCappedEligible.push({ d, amount });
                }
              } else {
                nonWarehouseEligible.push({ d, amount });
              }
            }

            // One salary advance per employee per folha (FIFO queue)
            nonWarehouseEligible = applySalaryAdvanceFifoForPeriod(
              nonWarehouseEligible,
              periodId,
              allPeriods
            );

            // PASS 1: Non-warehouse deductions — pool includes monthly bonus (adiantamentos podem descontar do bónus).
            let salaryPool = Math.max(
              0,
              payrollResult.netSalary + monthlyBonusForEntry - totalAbsenceDeduction
            );

            for (const { d, amount } of nonWarehouseEligible) {
              const installmentCap = Math.min(amount, d.remainingAmount > 0 ? d.remainingAmount : amount);
              const applied = Math.min(installmentCap, salaryPool);
              if (applied <= 0) {
                console.log(
                  `[Payroll] Deduction ${d.id} (${d.type}) skipped: no net salary left after other deductions`
                );
                continue;
              }
              salaryPool -= applied;

              if (d.type === 'loan') {
                loanDeduction += applied;
              } else if (d.type === 'salary_advance') {
                advanceDeduction += applied;
              } else {
                otherDeductions += applied;
              }
              deductionBreakdown.push({
                type: d.type,
                description: d.description,
                amount: applied,
                deductionId: d.id,
              });
            }

            let salaryPoolForWarehouse = salaryPool;

            const warehouseSort = (a: { d: any }, b: { d: any }) =>
              new Date(a.d.createdAt).getTime() - new Date(b.d.createdAt).getTime();

            // PASS 2a: Custom/full warehouse loss (no 25% cap) — all open perdas, FIFO by createdAt
            // (do not sequential-queue warehouse: that piled 6–7 open losses per person)
            const warehouseUncappedToApply = [...warehouseUncappedEligible].sort(warehouseSort);

            for (const { d, amount } of warehouseUncappedToApply) {
              const installmentCap = Math.min(amount, d.remainingAmount > 0 ? d.remainingAmount : amount);
              const applied = Math.min(installmentCap, salaryPoolForWarehouse);
              if (applied <= 0) {
                console.log(`[Payroll] Warehouse loss ${d.id} (custom): skipped — no net salary left after other deductions`);
                continue;
              }
              salaryPoolForWarehouse -= applied;
              otherDeductions += applied;
              deductionBreakdown.push({
                type: d.type,
                description: d.description,
                amount: applied,
                deductionId: d.id,
              });
              console.log(`[Payroll] Warehouse loss ${d.id} (custom): applied ${applied} of ${installmentCap} requested`);
            }

            // PASS 2b: Standard warehouse losses — all open lines share one 25% monthly cap (FIFO)
            const warehouseCap = Math.round(salaryPoolForWarehouse * 0.25);
            let warehouseCapRemaining = warehouseCap;

            const warehouseCappedToApply = [...warehouseCappedEligible].sort(warehouseSort);

            for (const { d, amount } of warehouseCappedToApply) {
              const installmentCap = Math.min(amount, d.remainingAmount > 0 ? d.remainingAmount : amount);
              const cappedAmount = Math.min(installmentCap, warehouseCapRemaining);
              if (cappedAmount <= 0) {
                console.log(`[Payroll] Warehouse loss ${d.id} skipped: no shared warehouse cap left (${warehouseCap} Kz)`);
                continue;
              }
              warehouseCapRemaining -= cappedAmount;
              otherDeductions += cappedAmount;
              deductionBreakdown.push({
                type: d.type,
                description: d.description,
                amount: cappedAmount,
                deductionId: d.id,
              });
              console.log(`[Payroll] Warehouse loss ${d.id}: requested ${amount}, applied ${cappedAmount} (25% cap ${warehouseCap} Kz)`);
            }

            // Extra pontual → dívida: user-defined amount (all or part of Extra) applied on top of monthly installments
            if (preservedOneOffDebtDiscount > 0) {
              const alreadyApplied = new Map<string, number>();
              for (const line of deductionBreakdown) {
                const id = line.deductionId;
                if (!id) continue;
                alreadyApplied.set(id, (alreadyApplied.get(id) || 0) + Number(line.amount || 0));
              }
              const allEmpDeds = deductionStore.getDeductionsByEmployee(emp.id) || [];
              const eligible = getDeductionsEligibleForOneOffDebt(allEmpDeds, periodId, allPeriods);
              const { allocations, applied } = allocateOneOffDebtDiscount(
                eligible,
                preservedOneOffDebtDiscount,
                alreadyApplied
              );
              for (const a of allocations) {
                if (a.type === 'loan') {
                  loanDeduction += a.amount;
                } else if (a.type === 'salary_advance') {
                  advanceDeduction += a.amount;
                } else {
                  otherDeductions += a.amount;
                }
                deductionBreakdown.push({
                  type: a.type,
                  description: a.description,
                  amount: a.amount,
                  deductionId: a.deductionId,
                  source: 'one_off_debt',
                });
              }
              if (applied > 0) {
                console.log(
                  `[Payroll] One-off debt discount for ${emp.id}: requested ${preservedOneOffDebtDiscount}, applied ${applied}`
                );
              }
            }
          }

          const totalExtraDeductions = loanDeduction + advanceDeduction + otherDeductions + totalAbsenceDeduction;

          const now = new Date().toISOString();

          newEntries.push({
              id: `entry-${periodId}-${emp.id}`,
              payrollPeriodId: periodId,
              employeeId: emp.id,
              employee: emp,
              ...payrollResult,
              netSalary: netAfterExtraDeductions(payrollResult.netSalary, totalExtraDeductions),
              totalDeductions: payrollResult.totalDeductions + totalExtraDeductions,
              monthlyBonus: monthlyBonusForEntry,
              oneOffExtra: preservedOneOffExtra,
              oneOffExtraNote: preservedOneOffExtraNote,
              oneOffDebtDiscount: preservedOneOffDebtDiscount,
              holidayBuyoutAmount: preservedHolidayBuyout,
              holidayBuyoutNote: preservedHolidayBuyoutNote,
              paidEarly: preservedPaidEarly,
              paidEarlyAt: preservedPaidEarlyAt,
              paidEarlyAmount: preservedPaidEarlyAmount,
              paidEarlyReason: preservedPaidEarlyReason,
              paidEarlyAuthorizedBy: preservedPaidEarlyAuthorizedBy,
              paidEarlyPaymentMethod: preservedPaidEarlyPaymentMethod,
              absenceDeduction: totalAbsenceDeduction,
              loanDeduction,
              advanceDeduction,
              daysAbsent: absenceDays,
              otherDeductions,
              deductionDetails: deductionBreakdown.length > 0 ? JSON.stringify(deductionBreakdown) : undefined,
              leaveNotes,
              overtimeHoursNormal,
              overtimeHoursNight,
              overtimeHoursHoliday,
              status: 'draft' as const,
              createdAt: now,
              updatedAt: now,
              _deductionIds: deductionBreakdown.map(db => db.deductionId),
          });
      }

      console.log('[Payroll] New entries to create:', newEntries.length);

      // SAFETY: Upsert first; only delete old entries if all writes succeed.
      // This prevents data loss if the server DB schema is outdated.
      const newIds = new Set(newEntries.map((e) => e.id));
      let allWritesOk = true;

      for (const e of newEntries) {
        // Remove internal tracking field before saving
        const { _deductionIds, ...entryData } = e;
        const row = mapEntryToDbRow(entryData as PayrollEntry);

        const inserted = await liveInsert('payroll_entries', row);
        if (inserted) continue;

        const { id: _id, ...updateRow } = row;
        const updated = await liveUpdate('payroll_entries', e.id, updateRow);
        if (!updated) {
          allWritesOk = false;
          console.error('[Payroll] Failed to save entry (insert/update):', e.id);
        }
      }

      if (allWritesOk) {
        for (const oldEntry of existingForPeriod) {
          if (!newIds.has(oldEntry.id)) {
            await liveDelete('payroll_entries', oldEntry.id);
          }
        }

        // Deductions are linked to the period only on APPROVE (see Payroll handleApprove).
        // Do not set is_applied here — that caused recalc to lock/wipe prior assignment.
      } else {
        console.error('[Payroll] Some entries failed to save; no deletions performed to avoid data loss.');
      }

      // Update period totals while preserving approved status when applicable.
      if (allWritesOk) {
        const totals = newEntries.reduce(
          (acc, entry) => ({
            totalGross: acc.totalGross + entry.grossSalary,
            totalNet: acc.totalNet + entry.netSalary,
            totalDeductions: acc.totalDeductions + entry.totalDeductions,
            totalEmployerCosts: acc.totalEmployerCosts + entry.totalEmployerCost,
          }),
          { totalGross: 0, totalNet: 0, totalDeductions: 0, totalEmployerCosts: 0 }
        );
        const now = new Date().toISOString();
        const currentPeriod = get().getPeriod(periodId);

        if (currentPeriod?.status === 'approved') {
          await liveUpdate('payroll_periods', periodId, {
            total_gross: totals.totalGross,
            total_net: totals.totalNet,
            total_deductions: totals.totalDeductions,
            total_employer_costs: totals.totalEmployerCosts,
            status: 'approved',
            processed_at: now,
            updated_at: now,
          });
        } else {
          await get().calculatePeriod(periodId);
        }
      }

      // Reload data from DB to ensure fresh state
      await get().loadPayroll();
    },

    toggle13thMonth: async (entryId, monthsWorked) => {
      const entry = get().entries.find((e) => e.id === entryId);
      if (!entry) return;

      // monthsWorked parameter is now used as a direct value override
      // If monthsWorked is provided as a specific amount, use it directly
      const subsidyValue = monthsWorked;

      const payrollResult = calculatePayroll({
        baseSalary: entry.baseSalary,
        mealAllowance: entry.mealAllowance,
        transportAllowance: entry.transportAllowance,
        otherAllowances: entry.otherAllowances,
        familyAllowanceValue: entry.familyAllowance,
        overtimeHoursNormal: entry.overtimeHoursNormal,
        overtimeHoursNight: entry.overtimeHoursNight,
        overtimeHoursHoliday: entry.overtimeHoursHoliday,
        isRetired: entry.employee?.isRetired ?? false,
        thirteenthMonthValue: subsidyValue,
        holidaySubsidyValue: entry.holidaySubsidy || 0,
      });

      const extraDeductions = (entry.loanDeduction || 0) + (entry.advanceDeduction || 0) + (entry.absenceDeduction || 0) + (entry.otherDeductions || 0);

      const updated: PayrollEntry = {
        ...entry,
        ...payrollResult,
        totalDeductions: payrollResult.totalDeductions + extraDeductions,
        netSalary: netAfterExtraDeductions(payrollResult.netSalary, extraDeductions),
        updatedAt: new Date().toISOString(),
      };

      const { id: _, ...data } = mapEntryToDbRow(updated);
      await liveUpdate('payroll_entries', entryId, data);

      if (entry.payrollPeriodId) {
        await get().calculatePeriod(entry.payrollPeriodId);
      }
    },

    toggleHolidaySubsidy: async (entryId) => {
      const entry = get().entries.find((e) => e.id === entryId);
      if (!entry) return;

      // This method now accepts the value directly via updateEntry flow
      // Keep for backward compatibility - toggles between 0 and default 50%
      const hasSubsidy = entry.holidaySubsidy > 0;
      const baseSalary = entry.baseSalary;
      const defaultValue = (entry.employee as any)?.holidaySubsidy ?? baseSalary * 0.5;
      const subsidyValue = hasSubsidy ? 0 : defaultValue;

      const payrollResult = calculatePayroll({
        baseSalary: entry.baseSalary,
        mealAllowance: entry.mealAllowance,
        transportAllowance: entry.transportAllowance,
        otherAllowances: entry.otherAllowances,
        familyAllowanceValue: entry.familyAllowance,
        overtimeHoursNormal: entry.overtimeHoursNormal,
        overtimeHoursNight: entry.overtimeHoursNight,
        overtimeHoursHoliday: entry.overtimeHoursHoliday,
        isRetired: entry.employee?.isRetired ?? false,
        thirteenthMonthValue: entry.thirteenthMonth || 0,
        holidaySubsidyValue: subsidyValue,
      });

      const extraDeductions = (entry.loanDeduction || 0) + (entry.advanceDeduction || 0) + (entry.absenceDeduction || 0) + (entry.otherDeductions || 0);

      const updated: PayrollEntry = {
        ...entry,
        ...payrollResult,
        totalDeductions: payrollResult.totalDeductions + extraDeductions,
        netSalary: netAfterExtraDeductions(payrollResult.netSalary, extraDeductions),
        updatedAt: new Date().toISOString(),
      };

      const { id: _, ...data } = mapEntryToDbRow(updated);
      await liveUpdate('payroll_entries', entryId, data);

      if (entry.payrollPeriodId) {
        await get().calculatePeriod(entry.payrollPeriodId);
      }
    },

    updateEntry: async (id, data) => {
      const now = new Date().toISOString();
      const entry = get().entries.find((e) => e.id === id);
      if (!entry) return;

      const updated = { ...entry, ...data, updatedAt: now };
      const { id: _, ...row } = mapEntryToDbRow(updated);
      await liveUpdate('payroll_entries', id, row);
      set((state) => ({
        entries: state.entries.map((e) => (e.id === id ? updated : e)),
      }));
    },

    updateAbsences: async (entryId, daysAbsent) => {
      const entry = get().entries.find((e) => e.id === entryId);
      if (!entry) return;

      // Use NEW formula: Full Salary (base + all bonuses) / 26 working days
      // This matches the bulk attendance calculation
      const fullMonthlySalary = 
        entry.baseSalary + 
        (entry.mealAllowance || 0) + 
        (entry.transportAllowance || 0) + 
        (entry.familyAllowance || 0) + 
        (entry.monthlyBonus || 0) + 
        (entry.holidaySubsidy || 0);
      
      const dailyRate = fullMonthlySalary / 26;
      const absenceDeduction = dailyRate * daysAbsent;
      
      const oldAbsenceDeduction = entry.absenceDeduction || 0;
      const difference = absenceDeduction - oldAbsenceDeduction;

      const updated: PayrollEntry = {
        ...entry,
        daysAbsent,
        absenceDeduction,
        totalDeductions: entry.totalDeductions + difference,
        netSalary: clampNetSalary(entry.netSalary - difference),
        updatedAt: new Date().toISOString(),
      };

      const { id: _, ...row } = mapEntryToDbRow(updated);
      await liveUpdate('payroll_entries', entryId, row);

      if (entry.payrollPeriodId) {
        await get().calculatePeriod(entry.payrollPeriodId);
      }
    },

    updateOvertime: async (entryId, hoursNormal, hoursNight, hoursHoliday) => {
      const entry = get().entries.find((e) => e.id === entryId);
      if (!entry) return;

      const payrollResult = calculatePayroll({
        baseSalary: entry.baseSalary,
        mealAllowance: entry.mealAllowance,
        transportAllowance: entry.transportAllowance,
        otherAllowances: entry.otherAllowances,
        familyAllowanceValue: entry.familyAllowance,
        overtimeHoursNormal: hoursNormal,
        overtimeHoursNight: hoursNight,
        overtimeHoursHoliday: hoursHoliday,
        isRetired: entry.employee?.isRetired ?? false,
        thirteenthMonthValue: entry.thirteenthMonth || 0,
        holidaySubsidyValue: entry.holidaySubsidy || 0,
      });

      const extraDeductions = (entry.loanDeduction || 0) + (entry.advanceDeduction || 0) + (entry.absenceDeduction || 0) + (entry.otherDeductions || 0);

      const updated: PayrollEntry = {
        ...entry,
        ...payrollResult,
        overtimeHoursNormal: hoursNormal,
        overtimeHoursNight: hoursNight,
        overtimeHoursHoliday: hoursHoliday,
        totalDeductions: payrollResult.totalDeductions + extraDeductions,
        netSalary: netAfterExtraDeductions(payrollResult.netSalary, extraDeductions),
        updatedAt: new Date().toISOString(),
      };

      const { id: _, ...row } = mapEntryToDbRow(updated);
      await liveUpdate('payroll_entries', entryId, row);

      if (entry.payrollPeriodId) {
        await get().calculatePeriod(entry.payrollPeriodId);
      }
    },

    getEntriesForPeriod: (periodId) => get().entries.filter((e) => e.payrollPeriodId === periodId),

    removeEntriesForEmployee: async (employeeId) => {
      const toRemove = get().entries.filter((e) => e.employeeId === employeeId);
      for (const e of toRemove) {
        await liveDelete('payroll_entries', e.id);
      }
    },

    recalculateEntry: async (id) => {
      const entry = get().entries.find((e) => e.id === id);
      if (!entry) return;

      const emp = entry.employee || useEmployeeStore.getState().employees.find(e => e.id === entry.employeeId);
      const payrollResult = calculatePayroll({
        baseSalary: entry.baseSalary,
        mealAllowance: entry.mealAllowance,
        transportAllowance: entry.transportAllowance,
        otherAllowances: entry.otherAllowances,
        familyAllowanceValue: entry.familyAllowance,
        overtimeHoursNormal: entry.overtimeHoursNormal,
        overtimeHoursNight: entry.overtimeHoursNight,
        overtimeHoursHoliday: entry.overtimeHoursHoliday,
        isRetired: emp?.isRetired ?? false,
        isColaborador: emp?.contractType === 'colaborador',
        thirteenthMonthValue: entry.thirteenthMonth || 0,
        holidaySubsidyValue: entry.holidaySubsidy || 0,
      });

      const extraDeductions = (entry.loanDeduction || 0) + (entry.advanceDeduction || 0) + (entry.absenceDeduction || 0) + (entry.otherDeductions || 0);

      const updated: PayrollEntry = {
        ...entry,
        ...payrollResult,
        totalDeductions: payrollResult.totalDeductions + extraDeductions,
        netSalary: netAfterExtraDeductions(payrollResult.netSalary, extraDeductions),
        updatedAt: new Date().toISOString(),
      };

      const { id: _, ...row } = mapEntryToDbRow(updated);
      await liveUpdate('payroll_entries', id, row);
    },

    recalculateAllEntries: async () => {
      const entries = get().entries;
      let recalculatedCount = 0;

      for (const entry of entries) {
        const period = get().getPeriod(entry.payrollPeriodId);
        // Recalculate open periods only. Approved and paid stay frozen.
        if (period && (period.status === 'draft' || period.status === 'calculated')) {
          const emp = entry.employee || useEmployeeStore.getState().employees.find(e => e.id === entry.employeeId);
          const payrollResult = calculatePayroll({
            baseSalary: entry.baseSalary,
            mealAllowance: entry.mealAllowance,
            transportAllowance: entry.transportAllowance,
            otherAllowances: entry.otherAllowances,
            familyAllowanceValue: entry.familyAllowance,
            overtimeHoursNormal: entry.overtimeHoursNormal,
            overtimeHoursNight: entry.overtimeHoursNight,
            overtimeHoursHoliday: entry.overtimeHoursHoliday,
            isRetired: emp?.isRetired ?? false,
            isColaborador: emp?.contractType === 'colaborador',
            thirteenthMonthValue: entry.thirteenthMonth || 0,
            holidaySubsidyValue: entry.holidaySubsidy || 0,
          });

          const extraDeductions = (entry.loanDeduction || 0) + (entry.advanceDeduction || 0) + (entry.absenceDeduction || 0) + (entry.otherDeductions || 0);

          const updated: PayrollEntry = {
            ...entry,
            ...payrollResult,
            totalDeductions: payrollResult.totalDeductions + extraDeductions,
            netSalary: netAfterExtraDeductions(payrollResult.netSalary, extraDeductions),
            updatedAt: new Date().toISOString(),
          };

          const { id: _, ...row } = mapEntryToDbRow(updated);
          await liveUpdate('payroll_entries', entry.id, row);
          recalculatedCount++;
        }
      }

      // Refresh totals for open periods. Approved and paid stay frozen.
      const openPeriods = get().periods.filter(p => p.status === 'draft' || p.status === 'calculated');
      for (const period of openPeriods) {
        await get().calculatePeriod(period.id);
      }

      return recalculatedCount;
    },

    getPayrollSummary: (periodId) => {
      const period = get().getPeriod(periodId);
      if (!period) return null;

      const entries = get().getEntriesForPeriod(periodId);

      const totals = entries.reduce(
        (acc, entry) => ({
          baseSalary: acc.baseSalary + entry.baseSalary,
          allowances: acc.allowances + entry.mealAllowance + entry.transportAllowance + entry.otherAllowances,
          overtime: acc.overtime + entry.overtimeNormal + entry.overtimeNight + entry.overtimeHoliday,
          subsidies: acc.subsidies + entry.thirteenthMonth + entry.holidaySubsidy,
          grossSalary: acc.grossSalary + entry.grossSalary,
          irt: acc.irt + entry.irt,
          inssEmployee: acc.inssEmployee + entry.inssEmployee,
          totalDeductions: acc.totalDeductions + entry.totalDeductions,
          netSalary: acc.netSalary + entry.netSalary,
          inssEmployer: acc.inssEmployer + entry.inssEmployer,
          totalEmployerCost: acc.totalEmployerCost + entry.totalEmployerCost,
        }),
        {
          baseSalary: 0,
          allowances: 0,
          overtime: 0,
          subsidies: 0,
          grossSalary: 0,
          irt: 0,
          inssEmployee: 0,
          totalDeductions: 0,
          netSalary: 0,
          inssEmployer: 0,
          totalEmployerCost: 0,
        }
      );

      const departmentMap = new Map<string, { count: number; gross: number; net: number }>();
      entries.forEach((entry) => {
        const dept = entry.employee?.department || 'Sem Departamento';
        const current = departmentMap.get(dept) || { count: 0, gross: 0, net: 0 };
        departmentMap.set(dept, {
          count: current.count + 1,
          gross: current.gross + entry.grossSalary,
          net: current.net + entry.netSalary,
        });
      });

      const byDepartment = Array.from(departmentMap.entries()).map(([dept, data]) => ({
        department: dept,
        employeeCount: data.count,
        totalGross: data.gross,
        totalNet: data.net,
      }));

      return { period, entries, totals, byDepartment };
    },

    calculatePeriod: async (periodId) => {
      const entries = get().getEntriesForPeriod(periodId);

      const totals = entries.reduce(
        (acc, entry) => ({
          totalGross: acc.totalGross + entry.grossSalary,
          totalNet: acc.totalNet + entry.netSalary,
          totalDeductions: acc.totalDeductions + entry.totalDeductions,
          totalEmployerCosts: acc.totalEmployerCosts + entry.totalEmployerCost,
        }),
        { totalGross: 0, totalNet: 0, totalDeductions: 0, totalEmployerCosts: 0 }
      );

      const now = new Date().toISOString();
      const period = get().getPeriod(periodId);
      if (!period) throw new Error('Payroll period not found');
      // Recalculate never invents or moves the attendance cutoff.
      // Only the explicit Close action sets that date.
      await liveUpdate('payroll_periods', periodId, {
        total_gross: totals.totalGross,
        total_net: totals.totalNet,
        total_deductions: totals.totalDeductions,
        total_employer_costs: totals.totalEmployerCosts,
        status: 'calculated',
        processed_at: now,
        updated_at: now,
      });
      await get().loadPayroll();
    },

    approvePeriod: async (periodId) => {
      const now = new Date().toISOString();
      await liveUpdate('payroll_periods', periodId, { status: 'approved', approved_at: now, updated_at: now });
    },

    reopenPeriod: async (periodId) => {
      const now = new Date().toISOString();
      // Reopen for edits; user must approve again afterwards.
      // Keep the attendance cutoff. Recalculate must not pull days after the close back into this month.
      await liveUpdate('payroll_periods', periodId, {
        status: 'calculated',
        approved_at: null,
        paid_at: null,
        updated_at: now,
      });

      // IMPORTANT: Refresh store state so UI becomes editable immediately
      await get().loadPayroll();
    },

    markAsPaid: async (periodId) => {
      const now = new Date().toISOString();
      await liveUpdate('payroll_periods', periodId, { status: 'paid', paid_at: now, updated_at: now });
    },

    // ATTENDANCE CLOSE/REOPEN - independent of payroll calculation
    closeAttendance: async (month: number, year: number, cutoffDateOverride?: string) => {
      const periodId = `period-${year}-${month}`;
      let period = get().getPeriod(periodId);
      
      console.log('[Attendance Close] Starting for', month, year, 'periodId:', periodId, 'exists:', !!period);
      
      // Create a draft period if one doesn't exist yet
      if (!period) {
        await get().createPeriod(year, month);
        console.log('[Attendance Close] Created new period');
      }
      
      const cutoffDate = cutoffDateOverride || todayLocalYmd();
      const now = new Date().toISOString();
      console.log('[Attendance Close] Setting cutoff_date:', cutoffDate);
      const updateResult = await liveUpdate('payroll_periods', periodId, {
        cutoff_date: cutoffDate,
        updated_at: now,
      });
      console.log('[Attendance Close] Update result:', updateResult);
      await get().loadPayroll();
      await rebuildDailyAttendanceAfterCutoffChange(month, year, get().periods);
      
      // Verify
      const verifyPeriod = get().periods.find(p => p.month === month && p.year === year);
      console.log('[Attendance Close] After reload, cutoffDate:', verifyPeriod?.cutoffDate);
    },

    reopenAttendance: async (month: number, year: number) => {
      const periodId = `period-${year}-${month}`;
      const period = get().getPeriod(periodId);
      if (!period) return;
      
      // Don't allow reopening if payroll is approved or paid
      if (period.status === 'approved' || period.status === 'paid') {
        throw new Error('Cannot reopen attendance for approved/paid period');
      }
      
      const now = new Date().toISOString();
      await liveUpdate('payroll_periods', periodId, {
        cutoff_date: null,
        updated_at: now,
      });
      await get().loadPayroll();
      await rebuildDailyAttendanceAfterCutoffChange(month, year, get().periods);
    },

    isAttendanceClosed: (month: number, year: number) => {
      const period = get().periods.find(p => p.month === month && p.year === year);
      return !!period?.cutoffDate;
    },

    getAttendanceCutoff: (month: number, year: number) => {
      const period = get().periods.find(p => p.month === month && p.year === year);
      return period?.cutoffDate || undefined;
    },

    // ARCHIVE SYSTEM: Closes the month, moves data to history, clears active items
    archivePeriod: async (periodId, deductionStore, absenceStore) => {
      const period = get().getPeriod(periodId);
      if (!period) {
        throw new Error('Period not found');
      }

      // Period must be approved first
      if (period.status !== 'approved' && period.status !== 'paid') {
        throw new Error('Period must be approved before archiving');
      }

      const now = new Date().toISOString();
      let archivedDeductions = 0;
      const archivedAbsences = 0;
      let installmentsCarried = 0;

      // 1. Get all deductions applied to this period and update their installment tracking
      const appliedDeductions = deductionStore.getDeductionsForPeriod(periodId);
      
      const { creditOneInstallment, computeDeductionBalances } = await import('./deduction-store');

      for (const deduction of appliedDeductions) {
        // Legacy rows may still be linked here if approve finalization did not run.
        const credit = creditOneInstallment(deduction);
        const balances = credit
          ? computeDeductionBalances(
              deduction.totalAmount,
              deduction.amount,
              credit.installmentsPaid ?? deduction.installmentsPaid,
              credit.remainingAmount
            )
          : computeDeductionBalances(
              deduction.totalAmount,
              deduction.amount,
              deduction.installmentsPaid,
              deduction.remainingAmount
            );

        await deductionStore.updateDeduction(deduction.id, {
          ...(credit || {}),
          remainingAmount: balances.remainingAmount,
          installments: balances.installments,
          isFullyPaid: balances.isFullyPaid,
          isApplied: false,
          payrollPeriodId: undefined,
        });

        if (balances.isFullyPaid) {
          archivedDeductions++;
          console.log(`[Payroll] Archived deduction ${deduction.id} as fully paid`);
        } else {
          installmentsCarried++;
          console.log(
            `[Payroll] Archived deduction ${deduction.id}: ${deduction.installmentsPaid}/${balances.installments} paid, ${balances.remainingAmount} remaining`
          );
        }
      }

      // 2. Keep presence, overtime, daily marks and absences as history.
      // Archive freezes the month; it never deletes those rows.
      void absenceStore;

      // 3. Mark period as paid/archived
      await liveUpdate('payroll_periods', periodId, { 
        status: 'paid', 
        paid_at: now, 
        updated_at: now 
      });

      // 4. Open the next payroll month so presence/OT can start from zero.
      const following = addCalendarMonths(period.year, period.month, 1);
      const nextExists = get().periods.some(
        (p) => p.year === following.year && p.month === following.month
      );
      if (!nextExists) {
        await get().createPeriod(following.year, following.month);
      }

      // Reload data
      await get().loadPayroll();

      console.log(`[Payroll] Archived period ${periodId}: ${archivedDeductions} deductions, ${archivedAbsences} absences, ${installmentsCarried} installments carried`);

      return { archivedDeductions, archivedAbsences, installmentsCarried };
    },

    // UNARCHIVE SYSTEM: Reverts archived/paid period back to approved status
    // This allows recovery from accidental archiving
    unarchivePeriod: async (periodId) => {
      const period = get().getPeriod(periodId);
      if (!period) {
        throw new Error('Period not found');
      }

      // Only paid/archived periods can be unarchived
      if (period.status !== 'paid') {
        throw new Error('Only archived (paid) periods can be unarchived');
      }

      const now = new Date().toISOString();

      // Revert to approved status
      await liveUpdate('payroll_periods', periodId, { 
        status: 'approved', 
        paid_at: null, 
        updated_at: now 
      });

      // Reload data
      await get().loadPayroll();

      console.log(`[Payroll] Unarchived period ${periodId} - reverted to approved status`);
    },
  }));

// Subscribe to PUSH data from server (TRUE SYNC - no refetch)
let unsubscribe: (() => void) | null = null;

export function initPayrollStoreSync() {
  if (unsubscribe) return;
  
  // PRIMARY: Receive full table data directly from server
  const unsubPeriods = onTableSync('payroll_periods', (table, rows) => {
    console.log('[Payroll] ← PUSH periods:', rows.length);
    const periods = rows.map(mapDbRowToPeriod);
    usePayrollStore.setState((state) => ({ ...state, periods, isLoaded: true }));
  });
  
  const unsubEntries = onTableSync('payroll_entries', (table, rows) => {
    console.log('[Payroll] ← PUSH entries:', rows.length);
    const entries = rows.map(mapDbRowToEntry);
    usePayrollStore.setState((state) => ({ ...state, entries, isLoaded: true }));
  });
  
  // FALLBACK: Legacy notification
  const unsubLegacy = onDataChange((table) => {
    if (table === 'payroll_periods' || table === 'payroll_entries') {
      console.log('[Payroll] Legacy notification, refreshing...');
      usePayrollStore.getState().loadPayroll();
    }
  });
  
  unsubscribe = () => {
    unsubPeriods();
    unsubEntries();
    unsubLegacy();
  };
}

export function cleanupPayrollStoreSync() {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
}
