import { create } from 'zustand';
import type {
  TerminationRecord,
  SalaryAdjustment,
  SalaryAdjustmentFormData,
  ApprovalStatus,
  BranchTransferRecord,
  BranchTransferFormData,
} from '@/types/hr';
import type { Employee } from '@/types/employee';
import { liveGetAll, liveInsert, liveUpdate, liveDelete, onTableSync, onDataChange } from '@/lib/db-live';
import { useEmployeeStore } from '@/stores/employee-store';
import { useBranchStore } from '@/stores/branch-store';
import { useAuditStore } from '@/stores/audit-store';
import { todayLocalYmd } from '@/lib/local-date';
import { useDeductionStore, creditDeductionPayment } from '@/stores/deduction-store';
import { useLoanStore } from '@/stores/loan-store';
import {
  buildTerminationSettlement,
  collectTerminationDebts,
  type TerminationSettlement,
} from '@/lib/termination-settlement';

interface HRState {
  terminations: TerminationRecord[];
  salaryAdjustments: SalaryAdjustment[];
  branchTransfers: BranchTransferRecord[];
  isLoaded: boolean;
  
  // Load from database
  loadHRData: () => Promise<void>;
  
  // Termination operations
  processTermination: (
    employee: Employee,
    terminationData: Omit<TerminationRecord, 'id' | 'employeeName' | 'createdAt' | 'updatedAt'>
  ) => Promise<{ success: boolean; record?: TerminationRecord; error?: string }>;
  requestTermination: (
    employee: Employee,
    terminationData: Omit<TerminationRecord, 'id' | 'employeeName' | 'createdAt' | 'updatedAt'>
  ) => Promise<{ success: boolean; record?: TerminationRecord; error?: string }>;
  confirmTermination: (
    terminationId: string,
    confirmer: { id: string; name: string }
  ) => Promise<{ success: boolean; record?: TerminationRecord; error?: string }>;
  updatePendingTermination: (
    terminationId: string,
    updates: Partial<
      Pick<
        TerminationRecord,
        | 'terminationDate'
        | 'reason'
        | 'reasonDetails'
        | 'yearsOfService'
        | 'finalBaseSalary'
        | 'severancePay'
        | 'proportionalLeave'
        | 'proportional13th'
        | 'proportionalHolidaySubsidy'
        | 'noticePeriodDays'
        | 'noticeCompensation'
        | 'unusedLeaveDays'
        | 'unusedLeaveCompensation'
        | 'totalPackage'
        | 'grossPackage'
        | 'debtDeducted'
        | 'netPackage'
        | 'writtenAgreement'
        | 'agreementNote'
      >
    >
  ) => Promise<{ success: boolean; record?: TerminationRecord; error?: string }>;
  rejectTermination: (
    terminationId: string,
    rejectedBy: string
  ) => Promise<{ success: boolean; error?: string }>;
  reverseTermination: (employeeId: string, reversedBy: string) => Promise<{ success: boolean; error?: string }>;
  getTerminationByEmployee: (employeeId: string) => TerminationRecord | undefined;
  getPendingTerminations: () => TerminationRecord[];
  
  // Salary adjustment operations
  requestSalaryAdjustment: (data: SalaryAdjustmentFormData, requestedBy: string) => Promise<{ success: boolean; error?: string }>;
  approveSalaryAdjustment: (id: string, approvedBy: string) => Promise<{ success: boolean; error?: string; applied?: boolean }>;
  applyDueSalaryAdjustments: () => Promise<number>;
  rejectSalaryAdjustment: (id: string, rejectedBy: string, reason: string) => Promise<{ success: boolean; error?: string }>;
  getAdjustmentsByEmployee: (employeeId: string) => SalaryAdjustment[];
  getPendingAdjustments: () => SalaryAdjustment[];

  // Branch transfer operations
  transferEmployeeBranch: (
    data: BranchTransferFormData,
    transferredBy: string
  ) => Promise<{ success: boolean; record?: BranchTransferRecord; error?: string }>;
  getTransfersByEmployee: (employeeId: string) => BranchTransferRecord[];
}

// Map DB row to TerminationRecord
function mapDbRowToTermination(row: any): TerminationRecord {
  return {
    id: row.id,
    employeeId: row.employee_id,
    employeeName: row.employee_name || '',
    terminationDate: row.termination_date,
    reason: row.reason || 'voluntary',
    reasonDetails: row.reason_details,
    yearsOfService: row.years_of_service || 0,
    finalBaseSalary: row.final_base_salary || 0,
    severancePay: row.severance_pay || 0,
    proportionalLeave: row.proportional_leave || 0,
    proportional13th: row.proportional_13th || 0,
    proportionalHolidaySubsidy: row.proportional_holiday_subsidy || 0,
    noticePeriodDays: row.notice_period_days || 0,
    noticeCompensation: row.notice_compensation || 0,
    unusedLeaveDays: row.unused_leave_days || 0,
    unusedLeaveCompensation: row.unused_leave_compensation || 0,
    totalPackage: row.total_package || 0,
    status: row.status || 'completed',
    requestedBy: row.requested_by || undefined,
    requestedById: row.requested_by_id || undefined,
    requestedAt: row.requested_at || undefined,
    confirmedBy: row.confirmed_by || undefined,
    confirmedById: row.confirmed_by_id || undefined,
    confirmedAt: row.confirmed_at || undefined,
    grossPackage: row.gross_package || row.total_package || 0,
    debtDeducted: row.debt_deducted || 0,
    netPackage: row.net_package || row.total_package || 0,
    writtenAgreement: row.written_agreement === 1,
    agreementNote: row.agreement_note || undefined,
    settlementJson: row.settlement_json || undefined,
    processedBy: row.processed_by || '',
    processedAt: row.processed_at || '',
    letterGenerated: row.letter_generated === 1,
    isLightExit: row.is_light_exit === 1,
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

function mapTerminationToDbRow(t: TerminationRecord): Record<string, any> {
  return {
    id: t.id,
    employee_id: t.employeeId,
    employee_name: t.employeeName,
    termination_date: t.terminationDate,
    reason: t.reason,
    reason_details: t.reasonDetails || null,
    years_of_service: t.yearsOfService,
    final_base_salary: t.finalBaseSalary,
    severance_pay: t.severancePay,
    proportional_leave: t.proportionalLeave,
    proportional_13th: t.proportional13th,
    proportional_holiday_subsidy: t.proportionalHolidaySubsidy,
    notice_period_days: t.noticePeriodDays,
    notice_compensation: t.noticeCompensation,
    unused_leave_days: t.unusedLeaveDays,
    unused_leave_compensation: t.unusedLeaveCompensation,
    total_package: t.totalPackage,
    status: t.status || 'completed',
    requested_by: t.requestedBy || null,
    requested_by_id: t.requestedById || null,
    requested_at: t.requestedAt || null,
    confirmed_by: t.confirmedBy || null,
    confirmed_by_id: t.confirmedById || null,
    confirmed_at: t.confirmedAt || null,
    gross_package: t.grossPackage ?? t.totalPackage,
    debt_deducted: t.debtDeducted || 0,
    net_package: t.netPackage ?? t.totalPackage,
    written_agreement: t.writtenAgreement ? 1 : 0,
    agreement_note: t.agreementNote || null,
    settlement_json: t.settlementJson || null,
    processed_by: t.processedBy,
    processed_at: t.processedAt,
    letter_generated: t.letterGenerated ? 1 : 0,
    is_light_exit: t.isLightExit ? 1 : 0,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
  };
}

interface AppliedSettlementItem {
  source: 'deduction' | 'loan';
  id: string;
  deducted: number;
  previousRemaining: number;
  previousInstallmentsPaid: number;
  previousIsFullyPaid?: boolean;
  previousLoanStatus?: string;
  previousEndDate?: string;
}

async function restoreAppliedSettlement(applied: AppliedSettlementItem[]): Promise<void> {
  for (const item of [...applied].reverse()) {
    if (item.source === 'deduction') {
      await useDeductionStore.getState().updateDeduction(item.id, {
        remainingAmount: item.previousRemaining,
        installmentsPaid: item.previousInstallmentsPaid,
        isFullyPaid: item.previousIsFullyPaid,
      });
    } else {
      await useLoanStore.getState().updateLoan(item.id, {
        remainingAmount: item.previousRemaining,
        paidInstallments: item.previousInstallmentsPaid,
        status: (item.previousLoanStatus as 'active' | 'paid' | 'cancelled') || 'active',
        endDate: item.previousEndDate,
      });
    }
  }
}

async function applySettlement(settlement: TerminationSettlement): Promise<AppliedSettlementItem[]> {
  const applied: AppliedSettlementItem[] = [];
  try {
    for (const line of settlement.lines) {
      if (line.deducted <= 0.01) continue;

      if (line.source === 'deduction') {
        const current = useDeductionStore.getState().deductions.find((d) => d.id === line.id);
        if (!current) throw new Error(`Dedução ${line.id} não encontrada`);
        const credit = creditDeductionPayment(current, line.deducted);
        if (!credit) throw new Error(`Não foi possível descontar ${line.label}`);
        applied.push({
          source: 'deduction',
          id: line.id,
          deducted: line.deducted,
          previousRemaining: current.remainingAmount,
          previousInstallmentsPaid: current.installmentsPaid,
          previousIsFullyPaid: current.isFullyPaid,
        });
        await useDeductionStore.getState().updateDeduction(line.id, credit);
      } else {
        const loan = useLoanStore.getState().loans.find((l) => l.id === line.id);
        if (!loan) throw new Error(`Empréstimo ${line.id} não encontrado`);
        applied.push({
          source: 'loan',
          id: line.id,
          deducted: line.deducted,
          previousRemaining: loan.remainingAmount,
          previousInstallmentsPaid: loan.paidInstallments,
          previousLoanStatus: loan.status,
          previousEndDate: loan.endDate,
        });
        await useLoanStore.getState().recordPayment(line.id, line.deducted);
      }
    }
    return applied;
  } catch (error) {
    await restoreAppliedSettlement(applied);
    throw error;
  }
}

async function restoreSettlement(
  settlement: TerminationSettlement & { applied?: AppliedSettlementItem[] }
): Promise<void> {
  if (settlement.applied?.length) {
    await restoreAppliedSettlement(settlement.applied);
    return;
  }

  for (const line of settlement.lines || []) {
    if (line.deducted <= 0.01) continue;
    if (line.source === 'deduction') {
      const current = useDeductionStore.getState().deductions.find((d) => d.id === line.id);
      if (!current) continue;
      await useDeductionStore.getState().updateDeduction(line.id, {
        remainingAmount: Math.min(current.totalAmount, current.remainingAmount + line.deducted),
        isFullyPaid: false,
      });
    } else {
      const loan = useLoanStore.getState().loans.find((l) => l.id === line.id);
      if (!loan) continue;
      await useLoanStore.getState().updateLoan(line.id, {
        remainingAmount: loan.remainingAmount + line.deducted,
        status: 'active',
        endDate: undefined,
      });
    }
  }
}

async function unlinkEmployeeDeductionsFromPayroll(employeeId: string): Promise<void> {
  const deductionStore = useDeductionStore.getState();
  const pending = deductionStore.deductions.filter(
    (d) => d.employeeId === employeeId && (d.isApplied || !d.isFullyPaid)
  );
  for (const d of pending) {
    await deductionStore.updateDeduction(d.id, {
      isApplied: false,
      payrollPeriodId: undefined,
    });
  }
}

// Map DB row to SalaryAdjustment
function mapDbRowToAdjustment(row: any): SalaryAdjustment {
  return {
    id: row.id,
    employeeId: row.employee_id,
    employeeName: row.employee_name || '',
    type: row.type || 'raise',
    effectiveDate: row.effective_date,
    previousSalary: row.previous_salary || 0,
    newSalary: row.new_salary || 0,
    changeAmount: row.change_amount || 0,
    changePercent: row.change_percent || 0,
    reason: row.reason || '',
    previousPosition: row.previous_position,
    newPosition: row.new_position,
    status: row.status || 'pending',
    requestedBy: row.requested_by || '',
    requestedAt: row.requested_at || '',
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    appliedAt: row.applied_at || undefined,
    rejectedBy: row.rejected_by,
    rejectedAt: row.rejected_at,
    rejectionReason: row.rejection_reason,
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

function mapAdjustmentToDbRow(a: SalaryAdjustment): Record<string, any> {
  return {
    id: a.id,
    employee_id: a.employeeId,
    employee_name: a.employeeName,
    type: a.type,
    effective_date: a.effectiveDate,
    previous_salary: a.previousSalary,
    new_salary: a.newSalary,
    change_amount: a.changeAmount,
    change_percent: a.changePercent,
    reason: a.reason,
    previous_position: a.previousPosition || null,
    new_position: a.newPosition || null,
    status: a.status,
    requested_by: a.requestedBy,
    requested_at: a.requestedAt,
    approved_by: a.approvedBy || null,
    approved_at: a.approvedAt || null,
    applied_at: a.appliedAt || null,
    rejected_by: a.rejectedBy || null,
    rejected_at: a.rejectedAt || null,
    rejection_reason: a.rejectionReason || null,
    created_at: a.createdAt,
    updated_at: a.updatedAt,
  };
}

function mapDbRowToBranchTransfer(row: any): BranchTransferRecord {
  return {
    id: row.id,
    employeeId: row.employee_id,
    employeeName: row.employee_name || '',
    fromBranchId: row.from_branch_id || '',
    fromBranchName: row.from_branch_name || '',
    toBranchId: row.to_branch_id || '',
    toBranchName: row.to_branch_name || '',
    effectiveDate: row.effective_date || '',
    reason: row.reason || undefined,
    transferredBy: row.transferred_by || '',
    transferredAt: row.transferred_at || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

function mapBranchTransferToDbRow(t: BranchTransferRecord): Record<string, any> {
  return {
    id: t.id,
    employee_id: t.employeeId,
    employee_name: t.employeeName,
    from_branch_id: t.fromBranchId,
    from_branch_name: t.fromBranchName,
    to_branch_id: t.toBranchId,
    to_branch_name: t.toBranchName,
    effective_date: t.effectiveDate,
    reason: t.reason || null,
    transferred_by: t.transferredBy,
    transferred_at: t.transferredAt,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
  };
}

export const useHRStore = create<HRState>()((set, get) => ({
  terminations: [],
  salaryAdjustments: [],
  branchTransfers: [],
  isLoaded: false,
  
  loadHRData: async () => {
    try {
      // Try to load from database tables (they may not exist yet)
      let terminations: TerminationRecord[] = [];
      let salaryAdjustments: SalaryAdjustment[] = [];
      let branchTransfers: BranchTransferRecord[] = [];
      
      try {
        const terminationRows = await liveGetAll<any>('terminations');
        terminations = terminationRows.map(mapDbRowToTermination);
      } catch (e) {
        console.log('[HR] Terminations table not available yet');
      }
      
      try {
        const adjustmentRows = await liveGetAll<any>('salary_adjustments');
        salaryAdjustments = adjustmentRows.map(mapDbRowToAdjustment);
      } catch (e) {
        console.log('[HR] Salary adjustments table not available yet');
      }

      try {
        const transferRows = await liveGetAll<any>('branch_transfers');
        branchTransfers = transferRows
          .map(mapDbRowToBranchTransfer)
          .sort((a, b) => (b.effectiveDate || '').localeCompare(a.effectiveDate || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
      } catch (e) {
        console.log('[HR] Branch transfers table not available yet');
      }
      
      set({ terminations, salaryAdjustments, branchTransfers, isLoaded: true });
      console.log(
        '[HR] Loaded',
        terminations.length,
        'terminations,',
        salaryAdjustments.length,
        'adjustments,',
        branchTransfers.length,
        'transfers'
      );
    } catch (error) {
      console.error('[HR] Error loading:', error);
      set({ isLoaded: true });
    }
  },
  
  processTermination: async (employee, terminationData) => {
    const now = new Date().toISOString();
    
    const record: TerminationRecord = {
      id: `term-${crypto.randomUUID()}`,
      employeeName: `${employee.firstName} ${employee.lastName}`,
      createdAt: now,
      updatedAt: now,
      ...terminationData,
    };
    
    try {
      // Save termination record
      const dbRow = mapTerminationToDbRow(record);
      await liveInsert('terminations', dbRow);
      
      const { updateEmployee } = useEmployeeStore.getState();
      await updateEmployee(employee.id, {
        status: 'terminated',
        exitDate: terminationData.terminationDate,
        exitReason: terminationData.reason,
        exitNote: terminationData.reasonDetails || undefined,
        exitProcessedBy: terminationData.processedBy,
        exitProcessedAt: terminationData.processedAt,
      } as any);
      
      // Log audit entry
      const { logAction } = useAuditStore.getState();
      logAction({
        action: 'employee_terminated',
        entityType: 'employee',
        entityId: employee.id,
        description: `Terminated ${record.employeeName} - ${record.reason} - Total: ${record.totalPackage}`,
      });
      
      // Update local state
      set(state => ({
        terminations: [...state.terminations, record],
      }));
      
      return { success: true, record };
    } catch (error) {
      console.error('[HR] Error processing termination:', error);
      
      const { updateEmployee } = useEmployeeStore.getState();
      await updateEmployee(employee.id, {
        status: 'terminated',
        exitDate: terminationData.terminationDate,
        exitReason: terminationData.reason,
        exitNote: terminationData.reasonDetails || undefined,
        exitProcessedBy: terminationData.processedBy,
        exitProcessedAt: terminationData.processedAt,
      } as any);
      
      set(state => ({
        terminations: [...state.terminations, record],
      }));
      
      return { success: true, record };
    }
  },
  
  getTerminationByEmployee: (employeeId) => {
    return get().terminations.find(t => t.employeeId === employeeId && (t.status || 'completed') === 'completed');
  },

  getPendingTerminations: () => {
    return get().terminations.filter(t => t.status === 'pending');
  },

  requestTermination: async (employee, terminationData) => {
    const existing = get().terminations.find(
      (t) => t.employeeId === employee.id && t.status === 'pending'
    );
    if (existing) {
      return { success: false, error: 'Já existe um pedido de rescisão pendente para este colaborador.' };
    }
    if (employee.status !== 'active') {
      return { success: false, error: 'O colaborador já não está activo.' };
    }

    const now = new Date().toISOString();
    const record: TerminationRecord = {
      id: `term-${crypto.randomUUID()}`,
      employeeName: `${employee.firstName} ${employee.lastName}`,
      createdAt: now,
      updatedAt: now,
      ...terminationData,
      status: 'pending',
      processedBy: '',
      processedAt: '',
    };

    try {
      const inserted = await liveInsert('terminations', mapTerminationToDbRow(record));
      if (!inserted) {
        return { success: false, error: 'Não foi possível guardar o pedido de rescisão.' };
      }
      set((state) => ({ terminations: [...state.terminations, record] }));
      useAuditStore.getState().logAction({
        action: 'employee_terminated',
        entityType: 'employee',
        entityId: employee.id,
        description: `Pedido de rescisão para ${record.employeeName} por ${record.requestedBy || ''}`,
      });
      return { success: true, record };
    } catch (error) {
      console.error('[HR] Error requesting termination:', error);
      return { success: false, error: 'Não foi possível guardar o pedido de rescisão.' };
    }
  },

  confirmTermination: async (terminationId, confirmer) => {
    const record = get().terminations.find((t) => t.id === terminationId);
    if (!record || record.status !== 'pending') {
      return { success: false, error: 'Pedido de rescisão pendente não encontrado.' };
    }
    const employee = useEmployeeStore.getState().employees.find((e) => e.id === record.employeeId);
    if (!employee || employee.status !== 'active') {
      return { success: false, error: 'O colaborador já não está activo.' };
    }

    const deductionStore = useDeductionStore.getState();
    const loanStore = useLoanStore.getState();
    if (!deductionStore.isLoaded) await deductionStore.loadDeductions();
    if (!loanStore.isLoaded) await loanStore.loadLoans();

    const debts = collectTerminationDebts(
      record.employeeId,
      useDeductionStore.getState().deductions,
      useLoanStore.getState().loans
    );
    const settlement = buildTerminationSettlement(
      record.grossPackage || record.totalPackage,
      debts,
      !!record.writtenAgreement
    );

    let applied: AppliedSettlementItem[] = [];
    try {
      applied = await applySettlement(settlement);
    } catch (error) {
      console.error('[HR] Settlement failed:', error);
      return { success: false, error: 'Não foi possível descontar as dívidas. A rescisão não foi confirmada.' };
    }

    const now = new Date().toISOString();
    const completed: TerminationRecord = {
      ...record,
      status: 'completed',
      confirmedBy: confirmer.name,
      confirmedById: confirmer.id,
      confirmedAt: now,
      processedBy: confirmer.name,
      processedAt: now,
      grossPackage: settlement.grossPackage,
      debtDeducted: settlement.deducted,
      netPackage: settlement.netPackage,
      totalPackage: record.grossPackage || record.totalPackage,
      settlementJson: JSON.stringify({ ...settlement, applied }),
      updatedAt: now,
    };

    try {
      const { id: _id, ...row } = mapTerminationToDbRow(completed);
      const updated = await liveUpdate('terminations', record.id, row);
      if (!updated) throw new Error('Não foi possível actualizar o pedido de rescisão');

      const employeeUpdate = await useEmployeeStore.getState().updateEmployee(record.employeeId, {
        status: 'terminated',
        exitDate: record.terminationDate,
        exitReason: record.reason,
        exitNote: record.reasonDetails || undefined,
        exitProcessedBy: confirmer.name,
        exitProcessedAt: now,
      } as any);
      if (!employeeUpdate.success) {
        const { id: _pendingId, ...pendingRow } = mapTerminationToDbRow(record);
        await liveUpdate('terminations', record.id, pendingRow);
        throw new Error(employeeUpdate.error || 'Não foi possível actualizar o colaborador');
      }

      try {
        await unlinkEmployeeDeductionsFromPayroll(record.employeeId);
      } catch (unlinkError) {
        console.warn('[HR] Could not unlink deductions after termination:', unlinkError);
      }

      useAuditStore.getState().logAction({
        action: 'employee_terminated',
        entityType: 'employee',
        entityId: record.employeeId,
        description: `Rescisão confirmada de ${record.employeeName} por ${confirmer.name}. Líquido: ${settlement.netPackage}`,
      });

      set((state) => ({
        terminations: state.terminations.map((t) => (t.id === record.id ? completed : t)),
      }));
      return { success: true, record: completed };
    } catch (error) {
      console.error('[HR] Confirm termination failed, restoring debts:', error);
      await restoreAppliedSettlement(applied);
      await useEmployeeStore.getState().updateEmployee(record.employeeId, {
        status: 'active',
        exitDate: undefined,
        exitReason: undefined,
        exitNote: undefined,
        exitProcessedBy: undefined,
        exitProcessedAt: undefined,
      } as any);
      return { success: false, error: 'A confirmação falhou. As dívidas foram repostas.' };
    }
  },

  updatePendingTermination: async (terminationId, updates) => {
    const record = get().terminations.find((t) => t.id === terminationId);
    if (!record || record.status !== 'pending') {
      return { success: false, error: 'Pedido de rescisão pendente não encontrado.' };
    }

    const updated: TerminationRecord = {
      ...record,
      ...updates,
      status: 'pending',
      updatedAt: new Date().toISOString(),
    };

    try {
      const { id: _id, ...row } = mapTerminationToDbRow(updated);
      const saved = await liveUpdate('terminations', record.id, row);
      if (!saved) {
        return { success: false, error: 'Não foi possível actualizar o pedido de rescisão.' };
      }
      set((state) => ({
        terminations: state.terminations.map((t) => (t.id === record.id ? updated : t)),
      }));
      useAuditStore.getState().logAction({
        action: 'employee_terminated',
        entityType: 'employee',
        entityId: record.employeeId,
        description: `Pedido de rescisão de ${record.employeeName} actualizado`,
      });
      return { success: true, record: updated };
    } catch (error) {
      console.error('[HR] Error updating pending termination:', error);
      return { success: false, error: 'Não foi possível actualizar o pedido de rescisão.' };
    }
  },

  rejectTermination: async (terminationId, rejectedBy) => {
    const record = get().terminations.find((t) => t.id === terminationId);
    if (!record || record.status !== 'pending') {
      return { success: false, error: 'Pedido de rescisão pendente não encontrado.' };
    }
    try {
      const rejected: TerminationRecord = {
        ...record,
        status: 'rejected',
        updatedAt: new Date().toISOString(),
      };
      const { id: _id, ...row } = mapTerminationToDbRow(rejected);
      const saved = await liveUpdate('terminations', record.id, row);
      if (!saved) {
        return { success: false, error: 'Não foi possível eliminar o pedido.' };
      }
      set((state) => ({
        terminations: state.terminations.map((t) => (t.id === record.id ? rejected : t)),
      }));
      useAuditStore.getState().logAction({
        action: 'termination_reversed',
        entityType: 'employee',
        entityId: record.employeeId,
        description: `Pedido de rescisão de ${record.employeeName} eliminado por ${rejectedBy}`,
      });
      return { success: true };
    } catch (error) {
      return { success: false, error: 'Não foi possível eliminar o pedido.' };
    }
  },
  
  reverseTermination: async (employeeId, reversedBy) => {
    const termination = get().terminations.find(
      (t) => t.employeeId === employeeId && (t.status || 'completed') === 'completed'
    );
    if (!termination) {
      return { success: false, error: 'Termination record not found' };
    }

    if (termination.settlementJson) {
      try {
        const deductionStore = useDeductionStore.getState();
        const loanStore = useLoanStore.getState();
        if (!deductionStore.isLoaded) await deductionStore.loadDeductions();
        if (!loanStore.isLoaded) await loanStore.loadLoans();
        const settlement = JSON.parse(termination.settlementJson) as TerminationSettlement & {
          applied?: AppliedSettlementItem[];
        };
        await restoreSettlement(settlement);
      } catch (e) {
        console.error('[HR] Could not restore termination debts:', e);
        return { success: false, error: 'Não foi possível repor as dívidas. A reactivação foi cancelada.' };
      }
    }
    
    try {
      // Delete the termination record from DB
      try {
        await liveDelete('terminations', termination.id);
      } catch (e) {
        console.warn('[HR] Could not delete termination from DB:', e);
      }
      
      const { updateEmployee, loadEmployees } = useEmployeeStore.getState();
      await updateEmployee(employeeId, {
        status: 'active',
        exitDate: undefined,
        exitReason: undefined,
        exitNote: undefined,
        exitProcessedBy: undefined,
        exitProcessedAt: undefined,
      } as any);
      await loadEmployees();
      
      // Log audit
      const { logAction } = useAuditStore.getState();
      logAction({
        action: 'termination_reversed',
        entityType: 'employee',
        entityId: employeeId,
        description: `Termination reversed for ${termination.employeeName} by ${reversedBy}`,
      });
      
      // Remove from local state
      set(state => ({
        terminations: state.terminations.filter(t => t.id !== termination.id),
      }));
      
      return { success: true };
    } catch (error) {
      console.error('[HR] Error reversing termination:', error);
      if (termination.settlementJson) {
        try {
          const settlement = JSON.parse(termination.settlementJson) as TerminationSettlement;
          await applySettlement(settlement);
        } catch (reapplyError) {
          console.error('[HR] Could not re-apply settlement after failed reverse:', reapplyError);
        }
      }
      return { success: false, error: 'Failed to reverse termination' };
    }
  },
  
  requestSalaryAdjustment: async (data, requestedBy) => {
    const { employees } = useEmployeeStore.getState();
    const employee = employees.find(e => e.id === data.employeeId);
    
    if (!employee) {
      return { success: false, error: 'Employee not found' };
    }
    
    const now = new Date().toISOString();
    const changeAmount = data.newSalary - employee.baseSalary;
    const changePercent = employee.baseSalary > 0 
      ? (changeAmount / employee.baseSalary) * 100 
      : 0;
    
    const adjustment: SalaryAdjustment = {
      id: `adj-${crypto.randomUUID()}`,
      employeeId: data.employeeId,
      employeeName: `${employee.firstName} ${employee.lastName}`,
      type: data.type,
      effectiveDate: data.effectiveDate,
      previousSalary: employee.baseSalary,
      newSalary: data.newSalary,
      changeAmount,
      changePercent,
      reason: data.reason,
      previousPosition: employee.position,
      newPosition: data.newPosition,
      status: 'pending',
      requestedBy,
      requestedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    
    try {
      const dbRow = mapAdjustmentToDbRow(adjustment);
      await liveInsert('salary_adjustments', dbRow);
      
      set(state => ({
        salaryAdjustments: [...state.salaryAdjustments, adjustment],
      }));
      
      return { success: true };
    } catch (error) {
      console.error('[HR] Error creating salary adjustment:', error);
      
      // Fallback: keep in memory
      set(state => ({
        salaryAdjustments: [...state.salaryAdjustments, adjustment],
      }));
      
      return { success: true };
    }
  },
  
  approveSalaryAdjustment: async (id, approvedBy) => {
    const adjustment = get().salaryAdjustments.find(a => a.id === id);
    if (!adjustment) {
      return { success: false, error: 'Adjustment not found' };
    }
    
    if (adjustment.status !== 'pending') {
      return { success: false, error: 'Adjustment already processed' };
    }
    
    const now = new Date().toISOString();
    const due = (adjustment.effectiveDate || '').slice(0, 10) <= todayLocalYmd();
    
    try {
      await liveUpdate('salary_adjustments', id, {
        status: 'approved',
        approved_by: approvedBy,
        approved_at: now,
        updated_at: now,
      });

      set(state => ({
        salaryAdjustments: state.salaryAdjustments.map(a =>
          a.id === id
            ? { ...a, status: 'approved' as ApprovalStatus, approvedBy, approvedAt: now, updatedAt: now }
            : a
        ),
      }));

      if (due) {
        await get().applyDueSalaryAdjustments();
      }
      
      return { success: true, applied: due };
    } catch (error) {
      console.error('[HR] Error approving adjustment:', error);
      return { success: false, error: 'Erro ao aprovar o ajuste' };
    }
  },

  applyDueSalaryAdjustments: async () => {
    const today = todayLocalYmd();
    const { employees, updateEmployee } = useEmployeeStore.getState();
    if (employees.length === 0) return 0;

    const due = get().salaryAdjustments
      .filter((a) => a.status === 'approved' && !a.appliedAt && (a.effectiveDate || '').slice(0, 10) <= today)
      .sort((a, b) => (a.effectiveDate || '').localeCompare(b.effectiveDate || '') || (a.approvedAt || '').localeCompare(b.approvedAt || ''));

    let applied = 0;
    for (const adjustment of due) {
      const employee = employees.find((e) => e.id === adjustment.employeeId)
        || useEmployeeStore.getState().employees.find((e) => e.id === adjustment.employeeId);
      if (!employee) continue;

      const alreadyApplied =
        employee.baseSalary === adjustment.newSalary &&
        (!adjustment.newPosition || employee.position === adjustment.newPosition);

      const now = new Date().toISOString();
      if (!alreadyApplied) {
        const updateData: { baseSalary: number; position?: string } = { baseSalary: adjustment.newSalary };
        if (adjustment.newPosition) updateData.position = adjustment.newPosition;
        await updateEmployee(adjustment.employeeId, updateData);
        useAuditStore.getState().logAction({
          action: 'salary_adjusted',
          entityType: 'employee',
          entityId: adjustment.employeeId,
          previousValue: JSON.stringify({ salary: adjustment.previousSalary }),
          newValue: JSON.stringify({ salary: adjustment.newSalary }),
          description: `Salary adjusted for ${adjustment.employeeName}: ${adjustment.previousSalary} → ${adjustment.newSalary} (${adjustment.changePercent.toFixed(1)}%)`,
        });
      }

      try {
        await liveUpdate('salary_adjustments', adjustment.id, { applied_at: now, updated_at: now });
      } catch (error) {
        console.warn('[HR] Could not persist applied_at for salary adjustment', adjustment.id, error);
      }

      set((state) => ({
        salaryAdjustments: state.salaryAdjustments.map((a) =>
          a.id === adjustment.id ? { ...a, appliedAt: now, updatedAt: now } : a
        ),
      }));
      applied++;
    }

    return applied;
  },
  
  rejectSalaryAdjustment: async (id, rejectedBy, reason) => {
    const adjustment = get().salaryAdjustments.find(a => a.id === id);
    if (!adjustment) {
      return { success: false, error: 'Adjustment not found' };
    }
    
    const now = new Date().toISOString();
    
    try {
      await liveUpdate('salary_adjustments', id, {
        status: 'rejected',
        rejected_by: rejectedBy,
        rejected_at: now,
        rejection_reason: reason,
        updated_at: now,
      });
    } catch (e) {
      // Ignore DB errors, just update local state
    }
    
    set(state => ({
      salaryAdjustments: state.salaryAdjustments.map(a =>
        a.id === id
          ? { ...a, status: 'rejected' as ApprovalStatus, rejectedBy, rejectedAt: now, rejectionReason: reason, updatedAt: now }
          : a
      ),
    }));
    
    return { success: true };
  },
  
  getAdjustmentsByEmployee: (employeeId) => {
    return get().salaryAdjustments
      .filter(a => a.employeeId === employeeId)
      .sort((a, b) => new Date(b.effectiveDate).getTime() - new Date(a.effectiveDate).getTime());
  },
  
  getPendingAdjustments: () => {
    return get().salaryAdjustments.filter(a => a.status === 'pending');
  },

  transferEmployeeBranch: async (data, transferredBy) => {
    const { employees, updateEmployee } = useEmployeeStore.getState();
    const employee = employees.find((e) => e.id === data.employeeId);
    if (!employee) {
      return { success: false, error: 'Employee not found' };
    }
    if (employee.status !== 'active') {
      return { success: false, error: 'Only active employees can be transferred' };
    }

    const toBranchId = (data.toBranchId || '').trim();
    if (!toBranchId) {
      return { success: false, error: 'Destination branch required' };
    }

    const fromBranchId = (employee.branchId || '').trim();
    if (fromBranchId && fromBranchId === toBranchId) {
      return { success: false, error: 'Employee is already in that branch' };
    }

    const branches = useBranchStore.getState().branches || [];
    const fromBranch = branches.find((b) => b.id === fromBranchId);
    const toBranch = branches.find((b) => b.id === toBranchId);
    if (!toBranch) {
      return { success: false, error: 'Destination branch not found' };
    }

    const effectiveDate = (data.effectiveDate || '').trim();
    if (!effectiveDate) {
      return { success: false, error: 'Effective date required' };
    }

    const now = new Date().toISOString();
    const record: BranchTransferRecord = {
      id: `xfer-${crypto.randomUUID()}`,
      employeeId: employee.id,
      employeeName: `${employee.firstName} ${employee.lastName}`,
      fromBranchId: fromBranchId || '',
      fromBranchName: fromBranch?.name || (fromBranchId ? fromBranchId : '—'),
      toBranchId,
      toBranchName: toBranch.name || toBranchId,
      effectiveDate,
      reason: data.reason?.trim() || undefined,
      transferredBy,
      transferredAt: now,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await liveInsert('branch_transfers', mapBranchTransferToDbRow(record));

      const updated = await updateEmployee(employee.id, { branchId: toBranchId });
      if (!updated.success) {
        return { success: false, error: updated.error || 'Failed to update employee branch' };
      }

      const { logAction } = useAuditStore.getState();
      logAction({
        action: 'employee_branch_transfer',
        entityType: 'employee',
        entityId: employee.id,
        description: `Transfer ${record.employeeName}: ${record.fromBranchName} → ${record.toBranchName} (${record.effectiveDate})`,
      });

      set((state) => ({
        branchTransfers: [record, ...state.branchTransfers],
      }));

      return { success: true, record };
    } catch (error: any) {
      console.error('[HR] Error transferring employee:', error);
      return { success: false, error: error?.message || 'Transfer failed' };
    }
  },

  getTransfersByEmployee: (employeeId) => {
    return get().branchTransfers.filter((t) => t.employeeId === employeeId);
  },
}));

// Initialize sync listener
let unsubscribe: (() => void) | null = null;

export function initHRStoreSync() {
  if (unsubscribe) return;
  
  const unsubTerminations = onTableSync('terminations', (table, rows) => {
    console.log('[HR] Terminations PUSH:', rows.length);
    const terminations = rows.map(mapDbRowToTermination);
    useHRStore.setState(state => ({ ...state, terminations }));
  });
  
  const unsubAdjustments = onTableSync('salary_adjustments', (table, rows) => {
    console.log('[HR] Adjustments PUSH:', rows.length);
    const salaryAdjustments = rows.map(mapDbRowToAdjustment);
    useHRStore.setState(state => ({ ...state, salaryAdjustments }));
  });

  const unsubTransfers = onTableSync('branch_transfers', (_table, rows) => {
    console.log('[HR] Branch transfers PUSH:', rows.length);
    const branchTransfers = rows
      .map(mapDbRowToBranchTransfer)
      .sort((a, b) => (b.effectiveDate || '').localeCompare(a.effectiveDate || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
    useHRStore.setState((state) => ({ ...state, branchTransfers }));
  });
  
  unsubscribe = () => {
    unsubTerminations();
    unsubAdjustments();
    unsubTransfers();
  };
}
