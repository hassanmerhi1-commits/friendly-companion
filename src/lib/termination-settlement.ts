import type { Deduction } from '@/types/deduction';
import type { Loan } from '@/stores/loan-store';

/** Lei 12/23 art. 248.º and 252.º — company debts withheld from pay, capped at 25%. */
export const TERMINATION_DEBT_CAP_RATE = 0.25;

export type SettlementSource = 'deduction' | 'loan';

export interface SettlementDebt {
  source: SettlementSource;
  id: string;
  label: string;
  type: string;
  remaining: number;
  /** Loan, salary advance: deductible within the legal cap. Others need a written agreement. */
  autoDeductible: boolean;
}

export interface SettlementLine extends SettlementDebt {
  deducted: number;
  remainingAfter: number;
}

export interface TerminationSettlement {
  grossPackage: number;
  capRate: number;
  capAmount: number;
  writtenAgreement: boolean;
  totalDebt: number;
  deducted: number;
  netPackage: number;
  remainderDebt: number;
  lines: SettlementLine[];
}

const AUTO_DEDUCTION_TYPES = new Set(['salary_advance', 'loan']);

export function loanDuplicatesOpenDeduction(loan: Loan, deductions: Deduction[]): boolean {
  const matchType = loan.type === 'advance' ? 'salary_advance' : 'loan';
  const remaining = Math.max(0, Number(loan.remainingAmount) || 0);
  return deductions.some((d) => {
    if (d.employeeId !== loan.employeeId || d.isFullyPaid || d.type !== matchType) return false;
    return Math.abs((Number(d.remainingAmount) || 0) - remaining) < 1;
  });
}

export function collectTerminationDebts(
  employeeId: string,
  deductions: Deduction[],
  loans: Loan[]
): SettlementDebt[] {
  const debts: SettlementDebt[] = [];

  for (const d of deductions) {
    if (d.employeeId !== employeeId || d.isFullyPaid) continue;
    const remaining = Math.max(0, Number(d.remainingAmount) || 0);
    if (remaining <= 0.01) continue;
    debts.push({
      source: 'deduction',
      id: d.id,
      label: d.description || d.type,
      type: d.type,
      remaining,
      autoDeductible: AUTO_DEDUCTION_TYPES.has(d.type),
    });
  }

  for (const loan of loans) {
    if (loan.employeeId !== employeeId || loan.status !== 'active') continue;
    const remaining = Math.max(0, Number(loan.remainingAmount) || 0);
    if (remaining <= 0.01) continue;
    // Payroll uses the deductions table. Skip a loan-table row that is the same open debt.
    if (loanDuplicatesOpenDeduction(loan, deductions)) continue;
    debts.push({
      source: 'loan',
      id: loan.id,
      label: loan.reason || (loan.type === 'advance' ? 'Adiantamento' : 'Empréstimo'),
      type: loan.type,
      remaining,
      autoDeductible: true,
    });
  }

  return debts;
}

export function buildTerminationSettlement(
  grossPackage: number,
  debts: SettlementDebt[],
  writtenAgreement: boolean
): TerminationSettlement {
  const gross = Math.max(0, Math.round(grossPackage));
  const capAmount = writtenAgreement ? gross : Math.round(gross * TERMINATION_DEBT_CAP_RATE);
  let left = Math.min(capAmount, gross);

  const ordered = [...debts].sort((a, b) => {
    if (a.autoDeductible !== b.autoDeductible) return a.autoDeductible ? -1 : 1;
    return 0;
  });

  const lines: SettlementLine[] = ordered.map((debt) => {
    const eligible = debt.autoDeductible || writtenAgreement;
    const deducted = eligible ? Math.min(debt.remaining, left) : 0;
    left -= deducted;
    return {
      ...debt,
      deducted: Math.round(deducted),
      remainingAfter: Math.max(0, Math.round(debt.remaining - deducted)),
    };
  });

  const deducted = lines.reduce((sum, line) => sum + line.deducted, 0);
  const totalDebt = debts.reduce((sum, debt) => sum + debt.remaining, 0);

  return {
    grossPackage: gross,
    capRate: TERMINATION_DEBT_CAP_RATE,
    capAmount,
    writtenAgreement,
    totalDebt: Math.round(totalDebt),
    deducted,
    netPackage: Math.max(0, gross - deducted),
    remainderDebt: Math.max(0, Math.round(totalDebt - deducted)),
    lines,
  };
}
