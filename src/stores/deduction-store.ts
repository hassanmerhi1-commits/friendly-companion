import { create } from 'zustand';
import type { Deduction, DeductionFormData, DeductionSchedulingMode, DeductionType } from '@/types/deduction';
import { isDeductionParallel, resolveSchedulingMode } from '@/lib/salary-advance-scheduling';
import { liveGetAll, liveInsert, liveUpdate, liveDelete, onTableSync, onDataChange } from '@/lib/db-live';
import { logAudit } from '@/lib/audit-helper';
import { calculatePayroll } from '@/lib/angola-labor-law';
import { useAuthStore } from '@/stores/auth-store';

const WAREHOUSE_LOSS_MAX_RATE = 0.25;
const BALANCE_EPSILON = 0.01;

export interface DeductionBalanceSnapshot {
  remainingAmount: number;
  installments: number;
  isFullyPaid: boolean;
}

/**
 * Single source of truth for deduction balances.
 * "Paid" status follows remaining balance, not installmentsPaid >= installments alone.
 */
export type DeductionBalanceOptions = {
  /** Keep planned installment count (do not auto-expand after partial payroll). */
  fixedInstallments?: number;
};

export function computeDeductionBalances(
  totalAmount: number,
  monthlyAmount: number,
  installmentsPaid: number,
  remainingOverride?: number,
  options?: DeductionBalanceOptions
): DeductionBalanceSnapshot {
  const total = Math.max(0, totalAmount);
  const monthly = Math.max(0, monthlyAmount);
  const paidCount = Math.max(0, installmentsPaid);

  let remainingAmount =
    remainingOverride !== undefined && !Number.isNaN(remainingOverride)
      ? Math.max(0, remainingOverride)
      : Math.max(0, total - paidCount * monthly);

  if (remainingAmount > total + BALANCE_EPSILON) {
    remainingAmount = Math.max(0, total - paidCount * monthly);
  }

  const futureInstallments =
    remainingAmount <= BALANCE_EPSILON
      ? 0
      : monthly > BALANCE_EPSILON
        ? Math.max(1, Math.ceil(remainingAmount / monthly))
        : 1;

  const installments =
    options?.fixedInstallments !== undefined
      ? Math.max(options.fixedInstallments, paidCount, 1)
      : Math.max(paidCount + futureInstallments, paidCount, 1);
  const isFullyPaid = remainingAmount <= BALANCE_EPSILON;

  return {
    remainingAmount: isFullyPaid ? 0 : remainingAmount,
    installments,
    isFullyPaid,
  };
}

/** Apply one payroll installment (monthly amount capped by remaining). */
export function creditOneInstallment(deduction: Deduction): Partial<Deduction> | null {
  return creditDeductionPayment(deduction, deduction.amount > 0 ? deduction.amount : deduction.remainingAmount);
}

/** Credit one installment using the real amount deducted in the payroll entry. */
export function creditDeductionPayment(deduction: Deduction, paidAmount: number): Partial<Deduction> | null {
  if (deduction.isFullyPaid || deduction.remainingAmount <= BALANCE_EPSILON) {
    return {
      remainingAmount: 0,
      isFullyPaid: true,
      installments: Math.max(deduction.installments, deduction.installmentsPaid),
    };
  }

  const payment = Math.min(Math.max(0, paidAmount), deduction.remainingAmount);
  if (payment <= BALANCE_EPSILON) return null;

  const newInstallmentsPaid = (deduction.installmentsPaid || 0) + 1;
  const newRemaining = Math.max(0, deduction.remainingAmount - payment);
  const balances = computeDeductionBalances(
    deduction.totalAmount,
    deduction.amount,
    newInstallmentsPaid,
    newRemaining,
    balanceOptionsForDeduction(deduction)
  );

  return {
    installmentsPaid: newInstallmentsPaid,
    remainingAmount: balances.remainingAmount,
    installments: balances.installments,
    isFullyPaid: balances.isFullyPaid,
  };
}

export function parseDeductionDetails(raw: unknown): Array<{ deductionId?: string; amount?: number }> {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function getDeductionHistoryCredits(finalizedOnly = true): Promise<Map<string, { count: number; amount: number }>> {
  const [entryRows, periodRows] = await Promise.all([
    liveGetAll<any>('payroll_entries'),
    liveGetAll<any>('payroll_periods'),
  ]);
  const periodStatus = new Map<string, string>(
    periodRows.map((p: any) => [p.id, p.status])
  );
  const credits = new Map<string, { count: number; amount: number }>();

  for (const entry of entryRows) {
    const periodId = entry.period_id || entry.payroll_period_id;
    const status = periodStatus.get(periodId);
    if (finalizedOnly && status !== 'approved' && status !== 'paid') continue;

    for (const detail of parseDeductionDetails(entry.deduction_details)) {
      const deductionId = detail.deductionId || (detail as any).deduction_id || (detail as any).id;
      if (!deductionId) continue;
      const amount = Number(detail.amount || 0);
      if (amount <= BALANCE_EPSILON) continue;

      const current = credits.get(deductionId) || { count: 0, amount: 0 };
      current.count += 1;
      current.amount += amount;
      credits.set(deductionId, current);
    }
  }

  return credits;
}

export async function getDeductionAppliedAmount(periodId: string, deductionId: string): Promise<number | undefined> {
  const entryRows = await liveGetAll<any>('payroll_entries');
  let total = 0;
  for (const entry of entryRows) {
    const rowPeriodId = entry.period_id || entry.payroll_period_id;
    if (rowPeriodId !== periodId) continue;

    for (const detail of parseDeductionDetails(entry.deduction_details)) {
      const detailId = detail.deductionId || (detail as any).deduction_id || (detail as any).id;
      if (detailId !== deductionId) continue;
      total += Number(detail.amount || 0);
    }
  }

  return total > BALANCE_EPSILON ? total : undefined;
}

/** Undo the installment credit written when this period was approved. */
export async function reverseApprovedPeriodDeductions(periodId: string) {
  const store = useDeductionStore.getState();
  const entryRows = await liveGetAll<any>('payroll_entries');
  const amounts = new Map<string, number>();

  for (const entry of entryRows) {
    const rowPeriodId = entry.period_id || entry.payroll_period_id;
    if (rowPeriodId !== periodId) continue;
    for (const detail of parseDeductionDetails(entry.deduction_details)) {
      const deductionId = detail.deductionId || (detail as { deduction_id?: string; id?: string }).deduction_id || (detail as { id?: string }).id;
      const amount = Number(detail.amount || 0);
      if (!deductionId || amount <= BALANCE_EPSILON) continue;
      amounts.set(deductionId, (amounts.get(deductionId) || 0) + amount);
    }
  }

  if (amounts.size === 0) return;

  for (const [deductionId, paidAmount] of amounts) {
    const deduction = store.deductions.find((d) => d.id === deductionId);
    if (!deduction) continue;
    const restoredRemaining = Math.min(
      Math.max(0, deduction.totalAmount),
      Math.max(0, deduction.remainingAmount) + paidAmount
    );
    await store.updateDeduction(deductionId, {
      remainingAmount: restoredRemaining,
      installmentsPaid: Math.max(0, (deduction.installmentsPaid || 0) - 1),
      isFullyPaid: false,
      isApplied: false,
      payrollPeriodId: undefined,
    });
  }

  console.log(`[Deductions] Reversed ${amounts.size} installment credit(s) for period ${periodId}`);
}

/** After payroll approval: count installments and release deductions for the next period. */
export async function finalizeApprovedPeriodDeductions(periodId: string) {
  const store = useDeductionStore.getState();
  const linked = store.deductions.filter(
    (d) => d.payrollPeriodId === periodId && d.isApplied && !d.isFullyPaid
  );

  if (linked.length === 0) return;

  for (const deduction of linked) {
    const appliedAmount = await getDeductionAppliedAmount(periodId, deduction.id);
    const credit = creditDeductionPayment(
      deduction,
      appliedAmount ?? (deduction.amount > 0 ? deduction.amount : deduction.remainingAmount)
    );
    const patch: Partial<Deduction> = {
      ...(credit || {}),
      isApplied: false,
      payrollPeriodId: undefined,
    };
    await store.updateDeduction(deduction.id, patch);
  }

  console.log(
    `[Deductions] Finalized ${linked.length} deduction(s) for approved period ${periodId}`
  );
}

/** Calculate net salary for an employee to determine 25% warehouse loss limit */
function getEmployeeNetSalary(emp: any): number {
  if (!emp) return 0;
  const result = calculatePayroll({
    baseSalary: emp.baseSalary || 0,
    mealAllowance: emp.mealAllowance || 0,
    transportAllowance: emp.transportAllowance || 0,
    otherAllowances: (emp.otherAllowances || 0) + (emp.monthlyBonus || 0),
    familyAllowanceValue: emp.familyAllowance || 0,
    isRetired: emp.isRetired || false,
    isColaborador: emp.contractType === 'colaborador',
  });
  return result.netSalary;
}

interface DeductionState {
  deductions: Deduction[];
  isLoaded: boolean;

  loadDeductions: () => Promise<void>;
  addDeduction: (data: DeductionFormData) => Promise<Deduction>;
  updateDeduction: (id: string, data: Partial<Deduction>) => Promise<void>;
  deleteDeduction: (id: string) => Promise<void>;
  getDeductionsByEmployee: (employeeId: string) => Deduction[];
  getPendingDeductions: (employeeId: string) => Deduction[];
  applyDeductionToPayroll: (id: string, payrollPeriodId: string) => Promise<void>;
  unapplyDeductionsFromPayroll: (payrollPeriodId: string) => Promise<void>;
  getDeductionsForPeriod: (payrollPeriodId: string) => Deduction[];
  getTotalPendingByEmployee: (employeeId: string) => number;
}

function balanceOptionsForDeduction(
  ded: Pick<Deduction, 'ignoreWarehouseCap' | 'installments'>
): DeductionBalanceOptions | undefined {
  if (ded.ignoreWarehouseCap && ded.installments > 0) {
    return { fixedInstallments: ded.installments };
  }
  return undefined;
}

function mapDbRowToDeduction(row: any): Deduction {
  const totalAmount = row.total_amount || row.amount || 0;
  const ignoreWarehouseCap = row.ignore_warehouse_cap === 1 || row.ignore_warehouse_cap === true;
  const installments = row.installments || 1;
  // Legacy compatibility: older DBs stored installment progress in `current_installment`
  const installmentsPaid = row.installments_paid ?? row.current_installment ?? 0;
  // Use the stored monthly amount if available; only fall back to division if not stored
  const storedAmount = row.amount;
  const monthlyAmount = (storedAmount && storedAmount > 0 && storedAmount !== totalAmount)
    ? storedAmount
    : (installments > 0 ? totalAmount / installments : totalAmount);
  const storedRemaining =
    row.remaining_amount !== null && row.remaining_amount !== undefined
      ? Number(row.remaining_amount)
      : undefined;
  const balanceOpts = ignoreWarehouseCap ? { fixedInstallments: installments } : undefined;
  const balances = computeDeductionBalances(
    totalAmount,
    monthlyAmount,
    installmentsPaid,
    storedRemaining,
    balanceOpts
  );

  return {
    id: row.id,
    employeeId: row.employee_id,
    type: row.type as DeductionType,
    description: row.description || '',
    totalAmount: totalAmount,
    amount: monthlyAmount,
    date: row.date || '',
    payrollPeriodId: row.payroll_period_id || undefined,
    deductFromPeriodId: row.deduct_from_period_id || undefined,
    isApplied: row.is_applied === 1,
    isFullyPaid: balances.isFullyPaid,
    installments: ignoreWarehouseCap ? installments : balances.installments,
    installmentsPaid: installmentsPaid,
    remainingAmount: balances.remainingAmount,
    ignoreWarehouseCap,
    schedulingMode: (row.scheduling_mode as DeductionSchedulingMode) || undefined,
    createdBy: row.created_by || undefined,
    createdByName: row.created_by_name || undefined,
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

function mapDeductionToDbRow(d: Deduction): Record<string, any> {
  return {
    id: d.id,
    employee_id: d.employeeId,
    type: d.type,
    description: d.description,
    total_amount: d.totalAmount,
    amount: d.amount,
    date: d.date,
    payroll_period_id: d.payrollPeriodId || null,
    deduct_from_period_id: d.deductFromPeriodId || null,
    is_applied: d.isApplied ? 1 : 0,
    is_fully_paid: d.isFullyPaid ? 1 : 0,
    installments: d.installments,
    installments_paid: d.installmentsPaid,
    // Legacy compatibility
    current_installment: d.installmentsPaid,
    remaining_amount: d.remainingAmount,
    ignore_warehouse_cap: d.ignoreWarehouseCap ? 1 : 0,
    scheduling_mode: resolveSchedulingMode(d),
    created_by: d.createdBy || null,
    created_by_name: d.createdByName || null,
    created_at: d.createdAt,
    updated_at: d.updatedAt,
  };
}

export const useDeductionStore = create<DeductionState>()((set, get) => ({
    deductions: [],
    isLoaded: false,

    loadDeductions: async () => {
      try {
        const rows = await liveGetAll<any>('deductions');
        const deductions = rows.map(mapDbRowToDeduction);
        set({ deductions, isLoaded: true });
        console.log('[Deductions] Loaded', deductions.length, 'deductions from DB');
      } catch (error) {
        console.error('[Deductions] Error loading:', error);
        set({ isLoaded: true });
      }
    },

    addDeduction: async (data: DeductionFormData) => {
      const now = new Date().toISOString();
      // Monthly amount is the primary input now (user sets prestação)
      const monthlyAmount = data.monthlyAmount && data.monthlyAmount > 0
        ? data.monthlyAmount
        : data.totalAmount;
      // Installments derived from totalAmount / monthlyAmount
      const installments = data.installments && data.installments > 0
        ? data.installments
        : (monthlyAmount > 0 ? Math.max(1, Math.ceil(data.totalAmount / monthlyAmount)) : 1);

      const ignoreWarehouseCap =
        data.type === 'warehouse_loss' && Boolean(data.ignoreWarehouseCap);

      const currentUser = useAuthStore.getState().currentUser;
      const createdBy = currentUser?.id;
      const createdByName =
        currentUser?.name?.trim() || currentUser?.username || undefined;

      const newDeduction: Deduction = {
        id: crypto.randomUUID(),
        employeeId: data.employeeId,
        type: data.type,
        description: data.description,
        totalAmount: data.totalAmount,
        amount: monthlyAmount,
        date: data.date,
        deductFromPeriodId: data.deductFromPeriodId,
        schedulingMode: data.schedulingMode || resolveSchedulingMode({ type: data.type }),
        isApplied: false,
        isFullyPaid: false,
        installments: installments,
        installmentsPaid: 0,
        remainingAmount: data.totalAmount,
        ignoreWarehouseCap,
        createdBy,
        createdByName,
        createdAt: now,
        updatedAt: now,
      };

      await liveInsert('deductions', mapDeductionToDbRow(newDeduction));
      await get().loadDeductions();
      
      logAudit({
        action: 'deduction_created',
        entityType: 'deduction',
        entityId: newDeduction.id,
        employeeId: newDeduction.employeeId,
        description: `Dedução criada: ${data.description} - ${data.totalAmount} AOA`,
        newValue: { type: data.type, description: data.description, totalAmount: data.totalAmount, installments: data.installments },
      });
      
      return newDeduction;
    },

    updateDeduction: async (id: string, data: Partial<Deduction>) => {
      const now = new Date().toISOString();
      const current = get().deductions.find((d) => d.id === id);
      if (!current) return;

      const merged = { ...current, ...data };
      const balances = computeDeductionBalances(
        merged.totalAmount,
        merged.amount,
        merged.installmentsPaid,
        merged.remainingAmount,
        balanceOptionsForDeduction(merged)
      );
      const updated: Deduction = {
        ...merged,
        remainingAmount: balances.remainingAmount,
        installments: merged.ignoreWarehouseCap ? merged.installments : balances.installments,
        isFullyPaid: balances.isFullyPaid,
        updatedAt: now,
      };
      const { id: _, ...row } = mapDeductionToDbRow(updated);
      await liveUpdate('deductions', id, row);
      await get().loadDeductions();
      
      logAudit({
        action: 'deduction_updated',
        entityType: 'deduction',
        entityId: id,
        employeeId: current.employeeId,
        description: `Dedução editada: ${current.description}`,
        previousValue: current as any,
        newValue: updated as any,
      });
    },

    deleteDeduction: async (id: string) => {
      const current = get().deductions.find(d => d.id === id);
      await liveDelete('deductions', id);
      await get().loadDeductions();
      
      if (current) {
        logAudit({
          action: 'deduction_deleted',
          entityType: 'deduction',
          entityId: id,
          employeeId: current.employeeId,
          description: `Dedução eliminada: ${current.description} - ${current.totalAmount} AOA`,
          previousValue: { type: current.type, description: current.description, totalAmount: current.totalAmount },
        });
      }
    },

    getDeductionsByEmployee: (employeeId: string) => {
      return get().deductions.filter((ded) => ded.employeeId === employeeId);
    },

    getPendingDeductions: (employeeId: string) => {
      return get().deductions.filter((ded) => ded.employeeId === employeeId && !ded.isApplied);
    },

    applyDeductionToPayroll: async (id: string, payrollPeriodId: string) => {
      const now = new Date().toISOString();
      await liveUpdate('deductions', id, { is_applied: 1, payroll_period_id: payrollPeriodId, updated_at: now });
      await get().loadDeductions();
    },

    // Unapply all deductions linked to a specific payroll period (used when reopening)
    unapplyDeductionsFromPayroll: async (payrollPeriodId: string) => {
      const now = new Date().toISOString();
      const linkedDeductions = get().deductions.filter(d => d.payrollPeriodId === payrollPeriodId);
      for (const d of linkedDeductions) {
        await liveUpdate('deductions', d.id, { is_applied: 0, payroll_period_id: null, updated_at: now });
      }
      await get().loadDeductions();
      console.log('[Deductions] Unapplied', linkedDeductions.length, 'deductions from period', payrollPeriodId);
    },

    // Get deductions applied to a specific period
    getDeductionsForPeriod: (payrollPeriodId: string) => {
      return get().deductions.filter(d => d.payrollPeriodId === payrollPeriodId);
    },

    getTotalPendingByEmployee: (employeeId: string) => {
      // Returns the total MONTHLY deduction amount for pending (not fully paid) deductions
      return get()
        .deductions.filter((ded) => ded.employeeId === employeeId && !ded.isFullyPaid)
        .reduce((sum, ded) => sum + ded.amount, 0);
    },
  }));

// Subscribe to PUSH data from server (TRUE SYNC - no refetch)
let unsubscribe: (() => void) | null = null;

export function initDeductionStoreSync() {
  if (unsubscribe) return;
  
  // PRIMARY: Receive full table data directly from server
  const unsubSync = onTableSync('deductions', (table, rows) => {
    console.log('[Deductions] ← PUSH received:', rows.length, 'deductions');
    const deductions = rows.map(mapDbRowToDeduction);
    useDeductionStore.setState({ deductions, isLoaded: true });
  });
  
  // FALLBACK: Legacy notification
  const unsubLegacy = onDataChange((table) => {
    if (table === 'deductions') {
      console.log('[Deductions] Legacy notification, refreshing...');
      useDeductionStore.getState().loadDeductions();
    }
  });
  
  unsubscribe = () => {
    unsubSync();
    unsubLegacy();
  };
}

export function cleanupDeductionStoreSync() {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
}

/** Effective total monthly deduction preview (warehouse lines share one 25% cap per employee, FIFO). */
export function getPendingDeductionsEffectiveMonthlyTotal(
  employeeId: string,
  deductions: Deduction[],
  employees: { id: string; baseSalary: number; mealAllowance?: number; transportAllowance?: number; otherAllowances?: number; monthlyBonus?: number; familyAllowance?: number; isRetired?: boolean; contractType?: string }[]
): number {
  const emp = employees.find((e) => e.id === employeeId);
  if (!emp) return 0;

  const netSalary = getEmployeeNetSalary(emp);
  const maxWarehouseMonthly = Math.round(netSalary * WAREHOUSE_LOSS_MAX_RATE);
  let warehousePool = maxWarehouseMonthly;

  const pending = deductions.filter((d) => d.employeeId === employeeId && !d.isFullyPaid);
  let total = 0;

  const nonWarehouse = pending.filter((d) => String(d.type || '').trim() !== 'warehouse_loss');
  const warehouseCappedParallel = pending
    .filter(
      (d) =>
        String(d.type || '').trim() === 'warehouse_loss' &&
        !d.ignoreWarehouseCap &&
        isDeductionParallel(d)
    )
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  const warehouseCappedSequential = pending
    .filter(
      (d) =>
        String(d.type || '').trim() === 'warehouse_loss' &&
        !d.ignoreWarehouseCap &&
        !isDeductionParallel(d)
    )
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  const warehouseUncappedParallel = pending
    .filter(
      (d) =>
        String(d.type || '').trim() === 'warehouse_loss' &&
        d.ignoreWarehouseCap &&
        isDeductionParallel(d)
    )
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  const warehouseUncappedSequential = pending
    .filter(
      (d) =>
        String(d.type || '').trim() === 'warehouse_loss' &&
        d.ignoreWarehouseCap &&
        !isDeductionParallel(d)
    )
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  const nonWarehouseAdvances = nonWarehouse.filter((d) => d.type === 'salary_advance');
  const nonWarehouseRest = nonWarehouse.filter((d) => d.type !== 'salary_advance');
  const parallelAdvances = nonWarehouseAdvances.filter((d) => isDeductionParallel(d));
  const sequentialAdvances = nonWarehouseAdvances.filter((d) => !isDeductionParallel(d));

  for (const d of nonWarehouseRest) {
    total += Math.min(d.amount, d.remainingAmount > 0 ? d.remainingAmount : d.amount);
  }
  for (const d of parallelAdvances) {
    total += Math.min(d.amount, d.remainingAmount > 0 ? d.remainingAmount : d.amount);
  }
  if (sequentialAdvances.length > 0) {
    const oldest = sequentialAdvances.sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    )[0];
    total += Math.min(oldest.amount, oldest.remainingAmount > 0 ? oldest.remainingAmount : oldest.amount);
  }
  for (const d of warehouseUncappedParallel) {
    total += Math.min(d.amount, d.remainingAmount > 0 ? d.remainingAmount : d.amount);
  }
  if (warehouseUncappedSequential.length > 0) {
    const oldest = warehouseUncappedSequential[0];
    total += Math.min(oldest.amount, oldest.remainingAmount > 0 ? oldest.remainingAmount : oldest.amount);
  }
  for (const d of warehouseCappedParallel) {
    const inst = Math.min(d.amount, d.remainingAmount > 0 ? d.remainingAmount : d.amount);
    const applied = Math.min(inst, warehousePool);
    total += applied;
    warehousePool -= applied;
  }
  if (warehouseCappedSequential.length > 0) {
    const oldest = warehouseCappedSequential[0];
    const inst = Math.min(oldest.amount, oldest.remainingAmount > 0 ? oldest.remainingAmount : oldest.amount);
    const applied = Math.min(inst, warehousePool);
    total += applied;
  }
  return total;
}

/**
 * Sync capped warehouse monthly amounts to legal 25% of net (per row).
 * Do NOT permanently shrink later rows via a shared pool — sequential FIFO is applied at Calcular.
 * Each open capped loss keeps monthly = min(25% net, remaining).
 */
export async function normalizeWarehouseLossDeductions() {
  try {
    const { useEmployeeStore } = await import('./employee-store');
    const employees = useEmployeeStore.getState().employees;
    const { deductions } = useDeductionStore.getState();

    const warehouseLosses = deductions.filter(
      (d) =>
        String(d.type || '').trim() === 'warehouse_loss' &&
        !d.isFullyPaid &&
        d.remainingAmount > BALANCE_EPSILON
    );

    const now = new Date().toISOString();
    const updates: Array<{
      id: string;
      payload: Record<string, any>;
      beforeAmount: number;
      afterAmount: number;
      employeeName: string;
    }> = [];

    for (const ded of warehouseLosses) {
      const emp = employees.find((e) => e.id === ded.employeeId);
      if (!emp) continue;

      const needsSchedulingFix = ded.schedulingMode === 'sequential';
      const empName = emp.firstName
        ? `${emp.firstName} ${emp.lastName}`
        : (emp as { name?: string }).name || ded.employeeId;

      // Custom/full override: only unstick sequential queue (do not rewrite monthly amount)
      if (ded.ignoreWarehouseCap) {
        if (needsSchedulingFix) {
          updates.push({
            id: ded.id,
            payload: {
              scheduling_mode: 'parallel',
              updated_at: now,
            },
            beforeAmount: ded.amount,
            afterAmount: ded.amount,
            employeeName: empName,
          });
        }
        continue;
      }

      const netSalary = getEmployeeNetSalary(emp);
      const maxMonthly = Math.round(netSalary * WAREHOUSE_LOSS_MAX_RATE);
      const rem = ded.remainingAmount > 0 ? ded.remainingAmount : ded.totalAmount;

      // Always unstick sequential queues even when monthly amount is already correct.
      if (maxMonthly <= 0 && !needsSchedulingFix) continue;

      const newAmount =
        maxMonthly > 0 ? Math.min(maxMonthly, rem) : ded.amount;
      if (newAmount <= BALANCE_EPSILON && !needsSchedulingFix) continue;

      const balances = computeDeductionBalances(
        ded.totalAmount,
        newAmount > BALANCE_EPSILON ? newAmount : ded.amount,
        ded.installmentsPaid,
        rem,
        balanceOptionsForDeduction({ ...ded, ignoreWarehouseCap: false })
      );

      const effectiveAmount = newAmount > BALANCE_EPSILON ? newAmount : ded.amount;
      const needsAmountFix = Math.abs(ded.amount - effectiveAmount) > BALANCE_EPSILON;
      const needsInstFix = balances.installments !== ded.installments;
      const needsRemainingFix = Math.abs(ded.remainingAmount - balances.remainingAmount) > BALANCE_EPSILON;
      const needsPaidFix = ded.isFullyPaid !== balances.isFullyPaid;

      if (needsAmountFix || needsInstFix || needsRemainingFix || needsPaidFix || needsSchedulingFix) {
        updates.push({
          id: ded.id,
          payload: {
            amount: effectiveAmount,
            installments: balances.installments,
            remaining_amount: balances.remainingAmount,
            is_fully_paid: balances.isFullyPaid ? 1 : 0,
            installments_paid: ded.installmentsPaid,
            current_installment: ded.installmentsPaid,
            ignore_warehouse_cap: 0,
            ...(needsSchedulingFix ? { scheduling_mode: 'parallel' } : {}),
            updated_at: now,
          },
          beforeAmount: ded.amount,
          afterAmount: effectiveAmount,
          employeeName: empName,
        });
      }
    }

    if (updates.length === 0) {
      console.log(
        `[Deductions] Warehouse 25% sync: no changes (${warehouseLosses.length} active capped warehouse records)`
      );
      return;
    }

    await Promise.all(updates.map((u) => liveUpdate('deductions', u.id, u.payload)));
    await useDeductionStore.getState().loadDeductions();

    updates.forEach((u) => {
      console.log(
        `[Deductions] Warehouse 25% sync: ${u.employeeName} id=${u.id} monthly ${u.beforeAmount} → ${u.afterAmount}`
      );
    });

    const parallelized = updates.filter((u) => u.payload.scheduling_mode === 'parallel').length;
    console.log(
      `[Deductions] Warehouse 25% sync applied to ${updates.length} deduction row(s)` +
        (parallelized ? ` (${parallelized} sequential→parallel)` : '')
    );
  } catch (error) {
    console.error('[Deductions] Error normalizing warehouse losses:', error);
  }
}

/**
 * Optional one-off repair only (Settings / maintenance). NOT used on Calcular —
 * overriding ignoreWarehouseCap there broke intentional custom amounts.
 * If a warehouse row is marked custom with monthly above the legal cap, but the last
 * approved/paid folha only applied ≤ 25%, reset to capped.
 */
export async function repairWarehouseCustomCapFromHistory(): Promise<number> {
  const { useEmployeeStore } = await import('./employee-store');
  const employees = useEmployeeStore.getState().employees;
  const { deductions } = useDeductionStore.getState();
  const [entryRows, periodRows] = await Promise.all([
    liveGetAll<any>('payroll_entries'),
    liveGetAll<any>('payroll_periods'),
  ]);
  const periodStatus = new Map<string, string>(periodRows.map((p: any) => [p.id, p.status]));

  const lastApplied = new Map<string, number>();
  for (const entry of entryRows) {
    const status = periodStatus.get(entry.period_id || entry.payroll_period_id);
    if (status !== 'approved' && status !== 'paid') continue;
    for (const detail of parseDeductionDetails(entry.deduction_details)) {
      const deductionId =
        detail.deductionId || (detail as { deduction_id?: string; id?: string }).deduction_id || (detail as { id?: string }).id;
      if (!deductionId) continue;
      const amount = Number(detail.amount || 0);
      if (amount > BALANCE_EPSILON) lastApplied.set(deductionId, amount);
    }
  }

  const now = new Date().toISOString();
  let repaired = 0;

  for (const ded of deductions) {
    if (String(ded.type || '').trim() !== 'warehouse_loss') continue;
    if (!ded.ignoreWarehouseCap || ded.isFullyPaid) continue;
    if (ded.remainingAmount <= BALANCE_EPSILON) continue;

    const emp = employees.find((e) => e.id === ded.employeeId);
    if (!emp) continue;
    const maxMonthly = Math.round(getEmployeeNetSalary(emp) * WAREHOUSE_LOSS_MAX_RATE);
    if (maxMonthly <= 0 || ded.amount <= maxMonthly + BALANCE_EPSILON) continue;

    const last = lastApplied.get(ded.id);
    if (last == null || last > maxMonthly + BALANCE_EPSILON) continue;

    const rem = ded.remainingAmount;
    const newAmount = Math.min(maxMonthly, rem);
    const balances = computeDeductionBalances(
      ded.totalAmount,
      newAmount,
      ded.installmentsPaid,
      rem
    );

    await liveUpdate('deductions', ded.id, {
      ignore_warehouse_cap: 0,
      amount: newAmount,
      installments: balances.installments,
      remaining_amount: balances.remainingAmount,
      is_fully_paid: balances.isFullyPaid ? 1 : 0,
      updated_at: now,
    });
    repaired++;
    console.log(
      `[Deductions] Repaired custom warehouse flag ${ded.id}: monthly ${ded.amount} → ${newAmount} (last approved applied ${last})`
    );
  }

  if (repaired > 0) {
    await useDeductionStore.getState().loadDeductions();
  }
  return repaired;
}

export type DeductionRebuildResult = {
  scanned: number;
  updated: number;
};

type MissingDeductionHistory = {
  deductionId: string;
  employeeId: string;
  type: DeductionType;
  description: string;
  installmentAmount: number;
  installmentCount: number;
  totalPaid: number;
};

async function collectMissingDeductionHistory(): Promise<Map<string, MissingDeductionHistory>> {
  const [entryRows, periodRows, deductionRows] = await Promise.all([
    liveGetAll<any>('payroll_entries'),
    liveGetAll<any>('payroll_periods'),
    liveGetAll<any>('deductions'),
  ]);
  const existingIds = new Set(deductionRows.map((r: any) => r.id));
  const periodStatus = new Map<string, string>(periodRows.map((p: any) => [p.id, p.status]));
  const missing = new Map<string, MissingDeductionHistory>();

  for (const entry of entryRows) {
    const periodId = entry.period_id || entry.payroll_period_id;
    const status = periodStatus.get(periodId);
    if (status !== 'approved' && status !== 'paid') continue;

    for (const detail of parseDeductionDetails(entry.deduction_details)) {
      const deductionId =
        detail.deductionId || (detail as { deduction_id?: string; id?: string }).deduction_id || (detail as { id?: string }).id;
      if (!deductionId || existingIds.has(deductionId)) continue;

      const amount = Number(detail.amount || 0);
      const current = missing.get(deductionId) || {
        deductionId,
        employeeId: entry.employee_id,
        type: ((detail as { type?: string }).type || 'other') as DeductionType,
        description: (detail as { description?: string }).description || '',
        installmentAmount: amount,
        installmentCount: 0,
        totalPaid: 0,
      };

      current.installmentCount += 1;
      current.totalPaid += amount;
      if (amount > current.installmentAmount) current.installmentAmount = amount;
      if ((detail as { description?: string }).description) {
        current.description = (detail as { description?: string }).description || current.description;
      }
      if ((detail as { type?: string }).type) {
        current.type = (detail as { type?: string }).type as DeductionType;
      }
      missing.set(deductionId, current);
    }
  }

  return missing;
}

/** Recreate deduction rows deleted from the DB but still referenced in approved/paid folhas. */
export async function restoreMissingDeductionsFromPayrollHistory(): Promise<number> {
  const missing = await collectMissingDeductionHistory();
  if (missing.size === 0) return 0;

  const now = new Date().toISOString();
  let restored = 0;

  for (const [id, info] of missing) {
    const monthly = info.installmentAmount;
    const totalPaid = info.totalPaid;
    const totalAmount =
      monthly > BALANCE_EPSILON && info.installmentCount > 0
        ? Math.max(totalPaid + monthly, totalPaid)
        : totalPaid;
    const remaining = Math.max(0, totalAmount - totalPaid);
    const balances = computeDeductionBalances(
      totalAmount,
      monthly > BALANCE_EPSILON ? monthly : remaining,
      info.installmentCount,
      remaining
    );

    await liveInsert('deductions', {
      id,
      employee_id: info.employeeId,
      type: info.type,
      description: info.description,
      total_amount: totalAmount,
      amount: monthly > BALANCE_EPSILON ? monthly : remaining,
      date: now.split('T')[0],
      payroll_period_id: null,
      deduct_from_period_id: null,
      is_applied: 0,
      is_fully_paid: balances.isFullyPaid ? 1 : 0,
      installments: balances.installments,
      installments_paid: info.installmentCount,
      current_installment: info.installmentCount,
      remaining_amount: balances.remainingAmount,
      ignore_warehouse_cap: 0,
      scheduling_mode: resolveSchedulingMode({ type: info.type }),
      created_at: now,
      updated_at: now,
    });
    restored++;
  }

  if (restored > 0) {
    await useDeductionStore.getState().loadDeductions();
    console.log(`[Deductions] Restored ${restored} missing row(s) from payroll history`);
  }

  return restored;
}

/** Clear is_applied links that still point at approved/paid months (should have been cleared on approve/archive). */
export async function clearStaleDeductionLinksFromClosedPeriods(): Promise<number> {
  const store = useDeductionStore.getState();
  const { usePayrollStore } = await import('./payroll-store');
  const periods = usePayrollStore.getState().periods;
  const now = new Date().toISOString();
  let cleared = 0;

  for (const d of store.deductions) {
    if (!d.isApplied || !d.payrollPeriodId) continue;
    const period = periods.find((p) => p.id === d.payrollPeriodId);
    if (!period || (period.status !== 'approved' && period.status !== 'paid')) continue;
    await liveUpdate('deductions', d.id, {
      is_applied: 0,
      payroll_period_id: null,
      updated_at: now,
    });
    cleared++;
  }

  if (cleared > 0) {
    await store.loadDeductions();
    console.log(`[Deductions] Cleared ${cleared} stale link(s) from approved/paid periods`);
  }
  return cleared;
}

/**
 * Before recalculating a draft/calculated folha: repair missing rows, rebuild balances,
 * and sync capped warehouse monthlies to 25%.
 * Never touch rows with ignoreWarehouseCap (user custom override) — Calcular must obey that.
 */
export async function prepareDeductionsForPayrollRecalc(): Promise<void> {
  await restoreMissingDeductionsFromPayrollHistory();
  await rebuildDeductionBalancesFromPayrollHistory();
  await clearStaleDeductionLinksFromClosedPeriods();
  // Do NOT call repairWarehouseCustomCapFromHistory here — it cleared intentional custom overrides.
  await normalizeWarehouseLossDeductions();
}

/**
 * Rebuild every deduction balance from approved/paid payroll sheets only.
 * Sum of deduction_details amounts is the source of truth (force write when different).
 */
export async function rebuildDeductionBalancesFromPayrollHistory(): Promise<DeductionRebuildResult> {
  const { deductions } = useDeductionStore.getState();
  const historyCredits = await getDeductionHistoryCredits(true);
  const now = new Date().toISOString();
  let updated = 0;

  for (const ded of deductions) {
    const history = historyCredits.get(ded.id);
    const historyPaidAmount = history?.amount ?? 0;
    const historyInstallments = history?.count ?? 0;
    const hasHistory = historyPaidAmount > BALANCE_EPSILON;

    const historyRemaining = hasHistory
      ? Math.max(0, ded.totalAmount - historyPaidAmount)
      : ded.totalAmount;

    const reconciledInstallmentsPaid = hasHistory ? historyInstallments : 0;

    const balances = computeDeductionBalances(
      ded.totalAmount,
      ded.amount,
      reconciledInstallmentsPaid,
      historyRemaining,
      balanceOptionsForDeduction(ded)
    );

    const needsUpdate =
      Math.abs(ded.remainingAmount - balances.remainingAmount) > BALANCE_EPSILON ||
      ded.installments !== balances.installments ||
      ded.isFullyPaid !== balances.isFullyPaid ||
      (ded.installmentsPaid || 0) !== reconciledInstallmentsPaid;

    if (!needsUpdate) continue;

    await liveUpdate('deductions', ded.id, {
      remaining_amount: balances.remainingAmount,
      installments: balances.installments,
      is_fully_paid: balances.isFullyPaid ? 1 : 0,
      installments_paid: reconciledInstallmentsPaid,
      current_installment: reconciledInstallmentsPaid,
      updated_at: now,
    });
    updated++;
  }

  if (updated > 0) {
    await useDeductionStore.getState().loadDeductions();
  }

  console.log(
    `[Deductions] History rebuild (approved/paid only): ${updated}/${deductions.length} row(s) updated`
  );

  return { scanned: deductions.length, updated };
}

/** Startup / manual: rebuild from history, normalize warehouse caps, rebuild again. */
export async function runDeductionBalanceMaintenance(): Promise<DeductionRebuildResult> {
  try {
    const first = await rebuildDeductionBalancesFromPayrollHistory();
    await normalizeWarehouseLossDeductions();
    const second = await rebuildDeductionBalancesFromPayrollHistory();
    return {
      scanned: first.scanned,
      updated: first.updated + second.updated,
    };
  } catch (error) {
    console.error('[Deductions] Balance maintenance failed:', error);
    return { scanned: 0, updated: 0 };
  }
}

/** @deprecated Use rebuildDeductionBalancesFromPayrollHistory or runDeductionBalanceMaintenance */
export async function reconcileDeductionBalances() {
  return rebuildDeductionBalancesFromPayrollHistory();
}

/** Display order for dossier / reports (matches Deduções page filters). */
export const DEDUCTION_TYPE_ORDER: DeductionType[] = [
  'salary_advance',
  'warehouse_loss',
  'unjustified_absence',
  'loan',
  'disciplinary',
  'other',
];

export function getDeductionTypeLabel(type: DeductionType, lang: string = 'pt'): string {
  const labels: Record<DeductionType, { pt: string; en: string; es: string; fr: string; ar: string }> = {
    salary_advance: { pt: 'Adiantamento Salarial', en: 'Salary Advance', es: 'Anticipo Salarial', fr: 'Avance sur Salaire', ar: 'سلفة راتب' },
    warehouse_loss: { pt: 'Perda no Armazém', en: 'Warehouse Loss', es: 'Pérdida en Almacén', fr: "Perte d'Entrepôt", ar: 'خسارة مستودع' },
    unjustified_absence: { pt: 'Falta Injustificada', en: 'Unjustified Absence', es: 'Falta Injustificada', fr: 'Absence Injustifiée', ar: 'غياب غير مبرر' },
    loan: { pt: 'Empréstimo', en: 'Loan', es: 'Préstamo', fr: 'Prêt', ar: 'قرض' },
    disciplinary: { pt: 'Desconto Disciplinar', en: 'Disciplinary Deduction', es: 'Deducción Disciplinaria', fr: 'Déduction Disciplinaire', ar: 'خصم تأديبي' },
    other: { pt: 'Outros', en: 'Other', es: 'Otros', fr: 'Autres', ar: 'أخرى' },
  };
  const validLang = (lang in labels.salary_advance) ? lang as keyof typeof labels.salary_advance : 'en';
  return labels[type]?.[validLang] ?? type;
}
