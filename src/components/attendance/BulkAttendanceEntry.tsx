import { useState, useMemo, useEffect } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Save, Calculator, Users, AlertTriangle, Search, Loader2, Baby, Info } from 'lucide-react';
import { useLanguage } from '@/lib/i18n';
import { useEmployeeStore } from '@/stores/employee-store';
import { useBranchStore } from '@/stores/branch-store';
import { useAuthStore } from '@/stores/auth-store';
import { useAbsenceStore } from '@/stores/absence-store';
import { useBulkAttendanceStore, calculateBulkAttendanceDeduction, calculateFullMonthlySalary, type BulkAttendanceEntry as BulkEntry } from '@/stores/bulk-attendance-store';
import { usePayrollStore } from '@/stores/payroll-store';
import { addCalendarMonths, isPayrollMonthFrozen } from '@/lib/payroll-cycle';
import { ABSENCE_TYPE_INFO } from '@/types/absence';
import {
  absenceOverlapsRange,
  getMonthDateRange,
  isAbsenceActiveToday,
  isPayrollLeaveAbsence,
} from '@/lib/absence-utils';
import { toast } from 'sonner';
import {
  AttendanceTablePanel,
  ATTENDANCE_TH,
  ATTENDANCE_TH_CENTER,
  ATTENDANCE_TH_RIGHT,
  ATTENDANCE_THEAD,
  ATTENDANCE_TD,
  ATTENDANCE_TBODY,
} from '@/components/attendance/AttendanceTablePanel';

interface LocalEntry {
  employeeId: string;
  absenceDays: number;
  justifiedAbsenceDays: number;
  delayHours: number;
}

interface BulkAttendanceEntryProps {
  month: number;
  year: number;
  periodId?: string;
  readOnly?: boolean;
  embedded?: boolean;
  branchFilter?: string;
}

export function BulkAttendanceEntry({
  month,
  year,
  periodId,
  readOnly = false,
  embedded = false,
  branchFilter,
}: BulkAttendanceEntryProps) {
  const { language } = useLanguage();
  const { getActiveEmployees } = useEmployeeStore();
  const { getActiveBranches, getBranch } = useBranchStore();
  const { currentUser } = useAuthStore();
  const { entries: savedEntries, saveBulkEntries, getEntriesForPeriod, isLoaded, loadEntries, deleteEntry } = useBulkAttendanceStore();
  const { absences } = useAbsenceStore();
  const periods = usePayrollStore((s) => s.periods);
  const monthFrozen = isPayrollMonthFrozen(periods, month, year);
  const locked = readOnly || monthFrozen;
  const currentCutoff = periods.find((p) => p.month === month && p.year === year)?.cutoffDate;
  const previous = addCalendarMonths(year, month, -1);
  const previousCutoff = periods.find((p) => p.month === previous.month && p.year === previous.year)?.cutoffDate;
  
  // Auto-set branch filter based on user's assigned branch
  const userBranchId = currentUser?.branchId;
  const [selectedBranch, setSelectedBranch] = useState<string>(userBranchId || 'all');
  const [searchTerm, setSearchTerm] = useState('');
  const [localEntries, setLocalEntries] = useState<Record<string, LocalEntry>>({});
  const [isSaving, setIsSaving] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);
  
  const branches = getActiveBranches();
  const activeEmployees = getActiveEmployees();
  
  // If user has a branch assigned, lock the filter
  const isBranchLocked = !!userBranchId && currentUser?.role !== 'admin';

  // Only leaves still active today (ended licences are past — not shown)
  const activeLeaves = useMemo(() => {
    const { monthStart, monthEnd } = getMonthDateRange(year, month);
    const leaveMap: Record<string, { type: string; label: string; days: number; status: string }[]> = {};

    for (const absence of absences) {
      if (!isPayrollLeaveAbsence(absence)) continue;
      if (!absenceOverlapsRange(absence, monthStart, monthEnd)) continue;
      if (!isAbsenceActiveToday(absence)) continue;

      if (!leaveMap[absence.employeeId]) leaveMap[absence.employeeId] = [];
      const typeInfo = ABSENCE_TYPE_INFO[absence.type];
      leaveMap[absence.employeeId].push({
        type: absence.type,
        label: language === 'pt' ? typeInfo.labelPt : typeInfo.labelEn,
        days: absence.days,
        status: absence.status,
      });
    }
    return leaveMap;
  }, [absences, month, year, language]);

  // Load saved entries when component mounts or month/year changes
  useEffect(() => {
    if (!isLoaded) {
      loadEntries();
    }
  }, [isLoaded, loadEntries]);

  useEffect(() => {
    if (branchFilter) setSelectedBranch(branchFilter);
  }, [branchFilter]);

  // Initialize local entries from saved data
  useEffect(() => {
    const periodEntries = getEntriesForPeriod(month, year);
    const initial: Record<string, LocalEntry> = {};
    
    periodEntries.forEach(entry => {
      initial[entry.employeeId] = {
        employeeId: entry.employeeId,
        absenceDays: entry.absenceDays,
        justifiedAbsenceDays: entry.justifiedAbsenceDays || 0,
        delayHours: entry.delayHours,
      };
    });
    
    setLocalEntries(initial);
    setHasChanges(false);
  }, [savedEntries, month, year, getEntriesForPeriod]);

  // Calculate full monthly salary (base + all bonuses) for deduction calculation
  const getFullSalary = (employee: typeof activeEmployees[0]) => {
    return calculateFullMonthlySalary({
      baseSalary: employee.baseSalary,
      mealAllowance: employee.mealAllowance,
      transportAllowance: employee.transportAllowance,
      familyAllowance: employee.familyAllowance,
      monthlyBonus: employee.monthlyBonus,
      holidaySubsidy: employee.holidaySubsidy,
      otherAllowances: employee.otherAllowances,
    });
  };

  // Calculate deduction amounts
  const calculateDeduction = (employee: typeof activeEmployees[0], absenceDays: number, delayHours: number) => {
    const fullMonthlySalary = getFullSalary(employee);
    return calculateBulkAttendanceDeduction(fullMonthlySalary, absenceDays, delayHours);
  };
  
  // Filter employees by branch and search term
  const filteredEmployees = useMemo(() => {
    return activeEmployees.filter(emp => {
      const matchesBranch = selectedBranch === 'all' || emp.branchId === selectedBranch;
      const fullName = `${emp.firstName} ${emp.lastName}`.toLowerCase();
      const matchesSearch = !searchTerm || 
        fullName.includes(searchTerm.toLowerCase()) ||
        emp.employeeNumber.toLowerCase().includes(searchTerm.toLowerCase());
      return matchesBranch && matchesSearch;
    });
  }, [activeEmployees, selectedBranch, searchTerm]);

  // Get or initialize entry for employee
  const getEntry = (employeeId: string): LocalEntry => {
    return localEntries[employeeId] || { employeeId, absenceDays: 0, justifiedAbsenceDays: 0, delayHours: 0 };
  };

  // Update entry
  const updateEntry = (employeeId: string, field: 'absenceDays' | 'justifiedAbsenceDays' | 'delayHours', value: number) => {
    const newValue = Math.max(0, value); // Ensure non-negative
    const maxValue = field === 'delayHours' ? 208 : 26; // Max 26 working days or 208 hours
    const clampedValue = Math.min(newValue, maxValue);
    
    setLocalEntries(prev => ({
      ...prev,
      [employeeId]: {
        ...getEntry(employeeId),
        [field]: clampedValue,
      },
    }));
    setHasChanges(true);
  };

  // Save all entries to database
  const handleSave = async () => {
    if (locked) {
      toast.error(
        language === 'pt'
          ? 'Este mês já está aprovado ou pago. As ausências ficam só para consulta.'
          : 'This month is already approved or paid. Absences are view-only.'
      );
      return;
    }
    setIsSaving(true);
    try {
      // Build entries to save with calculated deductions
      const entriesToSave: Omit<BulkEntry, 'id' | 'createdAt' | 'updatedAt'>[] = [];
      const entriesToDelete: string[] = [];
      
      for (const emp of activeEmployees) {
        const entry = localEntries[emp.id];
        const existingEntry = getEntriesForPeriod(month, year).find(e => e.employeeId === emp.id);
        
        // If entry has values > 0, save it
        if (entry && (entry.absenceDays > 0 || entry.justifiedAbsenceDays > 0 || entry.delayHours > 0)) {
          const fullSalary = getFullSalary(emp);
          const deduction = calculateBulkAttendanceDeduction(fullSalary, entry.absenceDays, entry.delayHours);
          
          entriesToSave.push({
            employeeId: emp.id,
            month,
            year,
            absenceDays: entry.absenceDays,
            justifiedAbsenceDays: entry.justifiedAbsenceDays,
            delayHours: entry.delayHours,
            dailyRate: deduction.dailyRate,
            hourlyRate: deduction.hourlyRate,
            absenceDeduction: deduction.absenceDeduction,
            delayDeduction: deduction.delayDeduction,
            totalDeduction: deduction.totalDeduction,
          });
        } 
        // If entry is now 0/0 but previously existed, mark for deletion
        else if (existingEntry && (!entry || (entry.absenceDays === 0 && entry.justifiedAbsenceDays === 0 && entry.delayHours === 0))) {
          entriesToDelete.push(existingEntry.id);
        }
      }
      
      // Save entries with values
      await saveBulkEntries(entriesToSave);
      
      // Delete entries that are now zero
      for (const id of entriesToDelete) {
        await deleteEntry(id);
      }
      
      setHasChanges(false);
      
      const totalChanges = entriesToSave.length + entriesToDelete.length;
      const justifiedOnlyCount = entriesToSave.filter(
        (e) =>
          (e.justifiedAbsenceDays || 0) > 0 &&
          (e.absenceDays || 0) === 0 &&
          (e.delayHours || 0) === 0
      ).length;

      toast.success(
        language === 'pt' 
          ? `${totalChanges} registos atualizados com sucesso`
          : `${totalChanges} records updated successfully`
      );
      if (justifiedOnlyCount > 0) {
        toast.warning(
          language === 'pt'
            ? `${justifiedOnlyCount} linha(s) só com faltas justificadas — não descontam do salário. Use «Faltas Injust.» para cortar pagamento.`
            : `${justifiedOnlyCount} row(s) with only justified absences — these do not cut pay. Use «Unjust. Abs.» to deduct salary.`
        );
      }
    } catch (error) {
      console.error('[BulkAttendance] Save error:', error);
      toast.error(
        language === 'pt'
          ? 'Erro ao guardar registos'
          : 'Error saving records'
      );
    } finally {
      setIsSaving(false);
    }
  };

  // Calculate totals for summary
  const totals = useMemo(() => {
    let totalAbsenceDays = 0;
    let totalJustifiedDays = 0;
    let totalDelayHours = 0;
    let totalDeduction = 0;
    let justifiedOnlyRows = 0;
    
    filteredEmployees.forEach(emp => {
      const entry = getEntry(emp.id);
      const deduction = calculateDeduction(emp, entry.absenceDays, entry.delayHours);
      totalAbsenceDays += entry.absenceDays;
      totalJustifiedDays += entry.justifiedAbsenceDays || 0;
      totalDelayHours += entry.delayHours;
      totalDeduction += deduction.totalDeduction;
      if (
        (entry.justifiedAbsenceDays || 0) > 0 &&
        (entry.absenceDays || 0) === 0 &&
        (entry.delayHours || 0) === 0
      ) {
        justifiedOnlyRows += 1;
      }
    });
    
    return { totalAbsenceDays, totalJustifiedDays, totalDelayHours, totalDeduction, justifiedOnlyRows };
  }, [filteredEmployees, localEntries]);

  const t = {
    title: language === 'pt' ? 'Registo de Ausências e Atrasos' : 'Absence and Delay Entry',
    subtitle: language === 'pt' 
      ? 'Registe os dias de ausência e horas de atraso por funcionário' 
      : 'Record absence days and delay hours per employee',
    periodLabel: language === 'pt' ? 'Período' : 'Period',
    branch: language === 'pt' ? 'Filial' : 'Branch',
    allBranches: language === 'pt' ? 'Todas as Filiais' : 'All Branches',
    search: language === 'pt' ? 'Pesquisar funcionário...' : 'Search employee...',
    employee: language === 'pt' ? 'Funcionário' : 'Employee',
    fullSalary: language === 'pt' ? 'Salário Total' : 'Full Salary',
    dailyRate: language === 'pt' ? 'Taxa Diária' : 'Daily Rate',
    absenceDays: language === 'pt' ? 'Faltas Injust.' : 'Unjust. Abs.',
    justifiedAbsenceDays: language === 'pt' ? 'Faltas Just.' : 'Just. Abs.',
    justifiedHint: language === 'pt'
      ? 'Justificadas NÃO descontam — só registo'
      : 'Justified do NOT cut pay — record only',
    delayHours: language === 'pt' ? 'Horas Atraso' : 'Delay Hours',
    deduction: language === 'pt' ? 'Desconto' : 'Deduction',
    save: language === 'pt' ? 'Guardar Todos' : 'Save All',
    saving: language === 'pt' ? 'Guardando...' : 'Saving...',
    noEmployees: language === 'pt' ? 'Nenhum funcionário encontrado' : 'No employees found',
    summary: language === 'pt' ? 'Resumo' : 'Summary',
    totalAbsenceDays: language === 'pt' ? 'Total Dias Ausência' : 'Total Absence Days',
    totalDelayHours: language === 'pt' ? 'Total Horas Atraso' : 'Total Delay Hours',
    totalDeduction: language === 'pt' ? 'Total Descontos' : 'Total Deductions',
    justifiedOnlyWarn: language === 'pt'
      ? 'só com faltas just. (sem desconto)'
      : 'justified-only (no pay cut)',
    formula: language === 'pt' ? 'Fórmula de Cálculo' : 'Calculation Formula',
    formulaDesc: language === 'pt' 
      ? 'Salário Total (base + bónus) ÷ 26 dias úteis = Taxa Diária | Taxa Diária ÷ 8 horas = Taxa Horária. Faltas justificadas não descontam.'
      : 'Total Salary (base + bonuses) ÷ 26 working days = Daily Rate | Daily Rate ÷ 8 hours = Hourly Rate. Justified absences do not cut pay.',
    unsavedChanges: language === 'pt' ? 'Alterações não guardadas' : 'Unsaved changes',
  };

  const isJustifiedOnly = (entry: LocalEntry) =>
    (entry.justifiedAbsenceDays || 0) > 0 &&
    (entry.absenceDays || 0) === 0 &&
    (entry.delayHours || 0) === 0;

  const monthNames = language === 'pt' 
    ? ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro']
    : ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  const formatCurrency = (value: number) => {
    return new Intl.NumberFormat('pt-AO', {
      style: 'currency',
      currency: 'AOA',
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).format(value);
  };

  const showBranchPicker = !isBranchLocked && !branchFilter;

  const saveButton = (
    <Button
      onClick={handleSave}
      disabled={isSaving || !hasChanges || locked}
      size="sm"
      className={embedded ? 'h-8 text-xs shrink-0 gap-1.5' : 'gap-2'}
    >
      {isSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
      {isSaving ? t.saving : t.save}
    </Button>
  );

  const summaryInline = (totals.totalAbsenceDays > 0 || totals.totalDelayHours > 0 || totals.justifiedOnlyRows > 0) && (
    <div className="flex items-center gap-3 text-xs shrink-0">
      <span className="text-muted-foreground">
        {t.totalAbsenceDays}: <strong className="text-foreground">{totals.totalAbsenceDays}</strong>
      </span>
      <span className="text-muted-foreground">
        {t.totalDelayHours}: <strong className="text-foreground">{totals.totalDelayHours}</strong>
      </span>
      {totals.justifiedOnlyRows > 0 && (
        <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400">
          <AlertTriangle className="h-3 w-3" />
          <strong>{totals.justifiedOnlyRows}</strong> {t.justifiedOnlyWarn}
        </span>
      )}
      <span className="text-destructive font-semibold">-{formatCurrency(totals.totalDeduction)}</span>
    </div>
  );

  if (embedded) {
    return (
      <AttendanceTablePanel
        toolbar={
          <div className="flex flex-wrap items-center gap-2 px-3 py-2">
            <Badge variant="outline" className="text-xs shrink-0">
              {monthNames[month - 1]} {year}
            </Badge>
            {currentCutoff && (
              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                {language === 'pt'
                  ? `Fecho ${currentCutoff}: este mapa só conta até essa data.`
                  : `Cutoff ${currentCutoff}: this sheet only counts through that date.`}
              </span>
            )}
            {previousCutoff && (
              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                {language === 'pt'
                  ? `Inclui dias depois do fecho de ${previousCutoff}.`
                  : `Includes days after the ${previousCutoff} cutoff.`}
              </span>
            )}
            <div className="relative flex-1 min-w-[120px] max-w-[200px]">
              <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                placeholder={t.search}
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="pl-8 h-8 text-xs"
              />
            </div>
            {showBranchPicker && (
              <Select value={selectedBranch} onValueChange={setSelectedBranch}>
                <SelectTrigger className="h-8 w-[140px] text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t.allBranches}</SelectItem>
                  {branches.map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {summaryInline}
            {hasChanges && (
              <Badge variant="outline" className="text-[10px] text-amber-600 border-amber-300 bg-amber-50 shrink-0">
                {t.unsavedChanges}
              </Badge>
            )}
            {saveButton}
          </div>
        }
      >
        <table className="w-full min-w-[900px] text-sm">
          <thead className={ATTENDANCE_THEAD}>
            <tr>
              <th className={`${ATTENDANCE_TH} min-w-[160px]`}>{t.employee}</th>
              <th className={ATTENDANCE_TH_RIGHT}>{t.fullSalary}</th>
              <th className={ATTENDANCE_TH_RIGHT}>{t.dailyRate}</th>
              <th className={`${ATTENDANCE_TH_CENTER} w-20`}>{t.absenceDays}</th>
              <th className={`${ATTENDANCE_TH_CENTER} w-24`}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="inline-flex items-center gap-0.5 cursor-help">
                      {t.justifiedAbsenceDays}
                      <Info className="h-3 w-3 text-amber-600" />
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>{t.justifiedHint}</TooltipContent>
                </Tooltip>
              </th>
              <th className={`${ATTENDANCE_TH_CENTER} w-20`}>{t.delayHours}</th>
              <th className={ATTENDANCE_TH_RIGHT}>{t.deduction}</th>
            </tr>
          </thead>
          <tbody className={ATTENDANCE_TBODY}>
            {filteredEmployees.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-3 py-8 text-center text-muted-foreground text-sm">
                  {t.noEmployees}
                </td>
              </tr>
            ) : (
              filteredEmployees.map((emp) => {
                const entry = getEntry(emp.id);
                const fullSalary = getFullSalary(emp);
                const deduction = calculateDeduction(emp, entry.absenceDays, entry.delayHours);
                const branchName = emp.branchId ? getBranch(emp.branchId)?.name : undefined;
                const empLeaves = activeLeaves[emp.id];
                const justifiedOnly = isJustifiedOnly(entry);

                return (
                  <tr
                    key={emp.id}
                    className={`${
                      empLeaves
                        ? 'bg-pink-50/50 dark:bg-pink-950/20'
                        : justifiedOnly
                          ? 'bg-amber-50/70 dark:bg-amber-950/20'
                          : ''
                    } hover:bg-muted/20`}
                  >
                    <td className={ATTENDANCE_TD}>
                      <div className="flex flex-col leading-tight">
                        <span className="font-medium text-sm">
                          {emp.firstName} {emp.lastName}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {emp.employeeNumber}
                          {branchName && ` • ${branchName}`}
                        </span>
                        {empLeaves && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="inline-flex items-center gap-0.5 text-[10px] text-pink-500 cursor-help">
                                <Baby className="h-3 w-3" />
                                {empLeaves[0].label}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {empLeaves.map((l, i) => (
                                <p key={i}>
                                  {l.label}: {l.days}{' '}
                                  {language === 'pt' ? 'dias — sem desconto' : 'days — no deduction'}
                                </p>
                              ))}
                            </TooltipContent>
                          </Tooltip>
                        )}
                      </div>
                    </td>
                    <td className={`${ATTENDANCE_TD} text-right font-mono text-xs`}>
                      {formatCurrency(fullSalary)}
                    </td>
                    <td className={`${ATTENDANCE_TD} text-right font-mono text-xs text-muted-foreground`}>
                      {formatCurrency(deduction.dailyRate)}
                    </td>
                    <td className={`${ATTENDANCE_TD} text-center`}>
                      <Input
                        type="number"
                        min={0}
                        max={26}
                        value={entry.absenceDays || ''}
                        onChange={(e) => updateEntry(emp.id, 'absenceDays', parseFloat(e.target.value) || 0)}
                        className="w-16 h-7 text-xs text-center mx-auto"
                        placeholder="0"
                        disabled={locked}
                      />
                    </td>
                    <td className={`${ATTENDANCE_TD} text-center`}>
                      <div className="flex flex-col items-center gap-0.5">
                        <Input
                          type="number"
                          min={0}
                          max={26}
                          value={entry.justifiedAbsenceDays || ''}
                          onChange={(e) =>
                            updateEntry(emp.id, 'justifiedAbsenceDays', parseFloat(e.target.value) || 0)
                          }
                          className={`w-16 h-7 text-xs text-center mx-auto ${
                            justifiedOnly ? 'border-amber-400 bg-amber-50 dark:bg-amber-950/40' : ''
                          }`}
                          placeholder="0"
                          disabled={locked}
                        />
                        {justifiedOnly && (
                          <span className="text-[9px] text-amber-700 dark:text-amber-400 leading-none">
                            {language === 'pt' ? 'sem desconto' : 'no pay cut'}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className={`${ATTENDANCE_TD} text-center`}>
                      <Input
                        type="number"
                        min={0}
                        max={208}
                        step={0.5}
                        value={entry.delayHours || ''}
                        onChange={(e) => updateEntry(emp.id, 'delayHours', parseFloat(e.target.value) || 0)}
                        className="w-16 h-7 text-xs text-center mx-auto"
                        placeholder="0"
                        disabled={locked}
                      />
                    </td>
                    <td className={`${ATTENDANCE_TD} text-right`}>
                      {deduction.totalDeduction > 0 ? (
                        <Badge variant="destructive" className="font-mono text-[10px] px-1.5 py-0">
                          -{formatCurrency(deduction.totalDeduction)}
                        </Badge>
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </AttendanceTablePanel>
    );
  }

  return (
    <div className="space-y-4">
      <Card className="bg-muted/50 border-dashed">
          <CardContent className="pt-4">
            <div className="flex items-start gap-3">
              <Calculator className="h-5 w-5 text-primary mt-0.5" />
              <div>
                <p className="font-medium text-sm">{t.formula}</p>
                <p className="text-sm text-muted-foreground">{t.formulaDesc}</p>
              </div>
            </div>
          </CardContent>
        </Card>

      <Card>
        <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-lg flex items-center gap-2">
                  <Users className="h-5 w-5" />
                  {t.title}
                </CardTitle>
                <CardDescription>{t.subtitle}</CardDescription>
              </div>
              <Badge variant="outline" className="text-sm">
                {t.periodLabel}: {monthNames[month - 1]} {year}
              </Badge>
            </div>
          </CardHeader>

        <CardContent>
          <div className="flex flex-col sm:flex-row gap-4 mb-4 shrink-0">
              <div className="flex-1">
                <Label>{t.branch}</Label>
                <Select value={selectedBranch} onValueChange={setSelectedBranch} disabled={isBranchLocked}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {!isBranchLocked && <SelectItem value="all">{t.allBranches}</SelectItem>}
                    {branches.map((branch) => (
                      <SelectItem key={branch.id} value={branch.id}>
                        {branch.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex-1">
                <Label>{t.search}</Label>
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                  <Input
                    placeholder={t.search}
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="pl-9"
                  />
                </div>
              </div>
            </div>

          <div className="border rounded-md">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[250px]">{t.employee}</TableHead>
                  <TableHead className="text-right">{t.fullSalary}</TableHead>
                  <TableHead className="text-right">{t.dailyRate}</TableHead>
                  <TableHead className="text-center w-[90px]">{t.absenceDays}</TableHead>
                  <TableHead className="text-center w-[100px]">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex items-center gap-0.5 cursor-help">
                          {t.justifiedAbsenceDays}
                          <Info className="h-3.5 w-3.5 text-amber-600" />
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>{t.justifiedHint}</TooltipContent>
                    </Tooltip>
                  </TableHead>
                  <TableHead className="text-center w-[90px]">{t.delayHours}</TableHead>
                  <TableHead className="text-right">{t.deduction}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredEmployees.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center py-8 text-muted-foreground">
                      {t.noEmployees}
                    </TableCell>
                  </TableRow>
                ) : (
                  filteredEmployees.map(emp => {
                    const entry = getEntry(emp.id);
                    const fullSalary = getFullSalary(emp);
                    const deduction = calculateDeduction(emp, entry.absenceDays, entry.delayHours);
                    const branchName = emp.branchId ? getBranch(emp.branchId)?.name : undefined;
                    const empLeaves = activeLeaves[emp.id];
                    const justifiedOnly = isJustifiedOnly(entry);
                    
                    return (
                      <TableRow
                        key={emp.id}
                        className={
                          empLeaves
                            ? 'bg-pink-50/50 dark:bg-pink-950/20'
                            : justifiedOnly
                              ? 'bg-amber-50/70 dark:bg-amber-950/20'
                              : ''
                        }
                      >
                        <TableCell>
                          <div className="flex flex-col">
                            <span className="font-medium">
                              {emp.firstName} {emp.lastName}
                            </span>
                            <span className="text-xs text-muted-foreground">
                              {emp.employeeNumber}
                              {branchName && ` • ${branchName}`}
                            </span>
                            {empLeaves && empLeaves.map((leave, i) => (
                              <span key={i} className="inline-flex items-center gap-1 text-xs mt-0.5">
                                <Baby className="h-3 w-3 text-pink-500" />
                                <span className="text-pink-600 dark:text-pink-400 font-medium">
                                  {leave.label} ({leave.days}d)
                                </span>
                              </span>
                            ))}
                          </div>
                        </TableCell>
                        <TableCell className="text-right font-mono">
                          {formatCurrency(fullSalary)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-muted-foreground">
                          {formatCurrency(deduction.dailyRate)}
                        </TableCell>
                        <TableCell>
                          <Input
                            type="number"
                            min={0}
                            max={26}
                            value={entry.absenceDays || ''}
                            onChange={(e) => updateEntry(emp.id, 'absenceDays', parseFloat(e.target.value) || 0)}
                            className="w-20 text-center mx-auto"
                            placeholder="0"
                            disabled={locked}
                          />
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col items-center gap-1">
                            <Input
                              type="number"
                              min={0}
                              max={26}
                              value={entry.justifiedAbsenceDays || ''}
                              onChange={(e) =>
                                updateEntry(emp.id, 'justifiedAbsenceDays', parseFloat(e.target.value) || 0)
                              }
                              className={`w-20 text-center mx-auto ${
                                justifiedOnly ? 'border-amber-400 bg-amber-50 dark:bg-amber-950/40' : ''
                              }`}
                              placeholder="0"
                              disabled={locked}
                            />
                            {justifiedOnly && (
                              <span className="text-[10px] text-amber-700 dark:text-amber-400">
                                {language === 'pt' ? 'sem desconto' : 'no pay cut'}
                              </span>
                            )}
                            {empLeaves && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span className="text-[10px] text-pink-500 cursor-help flex items-center gap-0.5">
                                    <Info className="h-3 w-3" />
                                    {language === 'pt' ? 'Licença activa' : 'Active leave'}
                                  </span>
                                </TooltipTrigger>
                                <TooltipContent>
                                  {empLeaves.map((l, i) => (
                                    <p key={i}>
                                      {l.label}: {l.days}{' '}
                                      {language === 'pt' ? 'dias — sem desconto' : 'days — no deduction'}
                                    </p>
                                  ))}
                                </TooltipContent>
                              </Tooltip>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <Input
                            type="number"
                            min={0}
                            max={208}
                            step={0.5}
                            value={entry.delayHours || ''}
                            onChange={(e) => updateEntry(emp.id, 'delayHours', parseFloat(e.target.value) || 0)}
                            className="w-20 text-center mx-auto"
                            placeholder="0"
                            disabled={locked}
                          />
                        </TableCell>
                        <TableCell className="text-right">
                          {deduction.totalDeduction > 0 ? (
                            <Badge variant="destructive" className="font-mono">
                              -{formatCurrency(deduction.totalDeduction)}
                            </Badge>
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>

          {(totals.totalAbsenceDays > 0 || totals.totalDelayHours > 0) && (
            <Card className="mt-4 bg-destructive/5 border-destructive/20">
              <CardContent className="pt-4">
                <div className="flex items-center gap-2 mb-3">
                  <AlertTriangle className="h-4 w-4 text-destructive" />
                  <span className="font-medium">{t.summary}</span>
                </div>
                <div className="grid grid-cols-3 gap-4 text-sm">
                  <div>
                    <span className="text-muted-foreground">{t.totalAbsenceDays}</span>
                    <p className="font-bold text-lg">{totals.totalAbsenceDays}</p>
                  </div>
                  <div>
                    <span className="text-muted-foreground">{t.totalDelayHours}</span>
                    <p className="font-bold text-lg">{totals.totalDelayHours}</p>
                  </div>
                  <div>
                    <span className="text-muted-foreground">{t.totalDeduction}</span>
                    <p className="font-bold text-lg text-destructive">
                      -{formatCurrency(totals.totalDeduction)}
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          <div className="flex items-center justify-between mt-4">
            {hasChanges && (
              <Badge variant="outline" className="text-amber-600 border-amber-300 bg-amber-50">
                {t.unsavedChanges}
              </Badge>
            )}
            <div className="ml-auto">{saveButton}</div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
