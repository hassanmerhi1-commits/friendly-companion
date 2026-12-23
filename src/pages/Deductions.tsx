import { useState, useMemo, useEffect } from 'react';
import { format } from 'date-fns';
import { pt } from 'date-fns/locale';
import { EmployeeSearchSelect } from "@/components/EmployeeSearchSelect";
import { TopNavLayout } from '@/components/layout/TopNavLayout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Progress } from '@/components/ui/progress';
import { useDeductionStore, getDeductionTypeLabel } from '@/stores/deduction-store';
import { usePayrollStore } from '@/stores/payroll-store';
import { useEmployeeStore } from '@/stores/employee-store';
import { useBranchStore } from '@/stores/branch-store';
import { calculatePayroll, formatAOA } from '@/lib/angola-labor-law';
import { useLanguage } from '@/lib/i18n';
import type { Deduction, DeductionType, DeductionFormData } from '@/types/deduction';
import { Wallet, Package, Plus, Trash2, CheckCircle, Pencil, Search, Info, AlertTriangle, MapPin, ListPlus, FileText, FileSpreadsheet } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { ATTENDANCE_PAGE } from '@/lib/page-layout';
import {
  AttendanceTablePanel,
  ATTENDANCE_TH,
  ATTENDANCE_TH_RIGHT,
  ATTENDANCE_TH_CENTER,
  ATTENDANCE_THEAD,
  ATTENDANCE_TD,
  ATTENDANCE_TBODY,
} from '@/components/attendance/AttendanceTablePanel';
import { useAuthStore } from '@/stores/auth-store';
import { useSettingsStore } from '@/stores/settings-store';
import { exportDeductionsRegisterToXlsx } from '@/lib/export-deductions-register';
import { DeductionFormDialog } from '@/components/deductions/DeductionFormDialog';
import { DeductionBatchRegister } from '@/components/deductions/DeductionBatchRegister';
import { AdvanceRequestsPanel } from '@/components/deductions/AdvanceRequestsPanel';
import { formatPeriodLabel, resolveSchedulingMode, defaultSchedulingModeForType } from '@/lib/salary-advance-scheduling';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { DeductionSchedulingMode } from '@/types/deduction';
import { buildSelectablePayrollMonths } from '@/lib/payroll-period-options';
import { calculateInstallments, effectiveMonthlyAmount } from '@/lib/deduction-entry';

const WAREHOUSE_LOSS_MAX_RATE = 0.25;

/** Accent-insensitive, whitespace-collapsed text for list search (matches Employees / EmployeeSearchSelect). */
const normalizeSearchText = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

export default function Deductions() {
  const { t, language } = useLanguage();
  const { hasPermission } = useAuthStore();
  const { settings } = useSettingsStore();
  const { deductions, updateDeduction, deleteDeduction } = useDeductionStore();
  const { periods } = usePayrollStore();
  const { employees } = useEmployeeStore();
  const { branches: allBranches } = useBranchStore();
  const activeBranches = allBranches.filter(b => b.isActive);
  const canOpenAdvanceTab =
    hasPermission('deductions.advance_tab') ||
    hasPermission('deductions.advance_request') ||
    hasPermission('deductions.advance_approve') ||
    hasPermission('deductions.view');
  const [mainTab, setMainTab] = useState<'register' | 'requests'>('register');
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const [isBatchRegisterOpen, setIsBatchRegisterOpen] = useState(false);
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false);
  const [editingDeduction, setEditingDeduction] = useState<Deduction | null>(null);
  const [filterType, setFilterType] = useState<string>('all');
  // Default "all" so paid history is visible when looking someone up (Em curso hid paid rows).
  const [filterStatus, setFilterStatus] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [filterEmployee, setFilterEmployee] = useState<string>('all');
  const [filterBranch, setFilterBranch] = useState<string>('all');
  const [manualOverride, setManualOverride] = useState(false);
  const [isExportingExcel, setIsExportingExcel] = useState(false);
  /** Explicit monthly prestação on edit — must NOT be recomputed as total÷installments. */
  const [editMonthlyPrestacao, setEditMonthlyPrestacao] = useState(0);
  const [formData, setFormData] = useState<DeductionFormData>({
    employeeId: '',
    type: 'salary_advance',
    description: '',
    totalAmount: 0,
    date: new Date().toISOString().split('T')[0],
    installments: 1,
    schedulingMode: 'parallel',
  });

  const filteredDeductions = useMemo(() => {
    let result = deductions;
    if (filterType !== 'all') result = result.filter(d => d.type === filterType);
    if (filterStatus === 'pending' || filterStatus === 'in_progress') {
      // Em curso = unpaid for staff still in company (exited debts stay out of this list)
      result = result.filter((d) => {
        if (d.isFullyPaid) return false;
        const emp = employees.find((e) => e.id === d.employeeId);
        return emp?.status !== 'terminated';
      });
    }
    if (filterStatus === 'paid') result = result.filter(d => d.isFullyPaid);
    if (filterStatus === 'exited') {
      result = result.filter((d) => {
        if (d.isFullyPaid) return false;
        const emp = employees.find((e) => e.id === d.employeeId);
        return emp?.status === 'terminated';
      });
    }
    if (filterEmployee !== 'all') result = result.filter(d => d.employeeId === filterEmployee);
    if (filterBranch !== 'all') {
      result = result.filter(d => {
        const emp = employees.find(e => e.id === d.employeeId);
        return emp?.branchId === filterBranch;
      });
    }
    if (searchQuery.trim()) {
      const q = normalizeSearchText(searchQuery);
      result = result.filter((d) => {
        const emp = employees.find((e) => e.id === d.employeeId);
        const empName = emp ? normalizeSearchText(`${emp.firstName} ${emp.lastName}`) : '';
        const desc = normalizeSearchText(d.description || '');
        return empName.includes(q) || desc.includes(q);
      });
    }
    return result;
  }, [deductions, filterType, filterStatus, filterEmployee, filterBranch, searchQuery, employees]);

  const pendingDeductions = deductions.filter((d) => {
    if (d.isFullyPaid) return false;
    const emp = employees.find((e) => e.id === d.employeeId);
    return emp?.status !== 'terminated';
  });
  const totalPending = pendingDeductions.reduce((sum, d) => sum + d.remainingAmount, 0);

  const getEmployeeNetSalary = (employeeId: string) => {
    const employee = employees.find(e => e.id === employeeId);
    if (!employee) return 0;

    const result = calculatePayroll({
      baseSalary: employee.baseSalary,
      mealAllowance: employee.mealAllowance,
      transportAllowance: employee.transportAllowance,
      otherAllowances: (employee.otherAllowances || 0) + (employee.monthlyBonus || 0),
      familyAllowanceValue: employee.familyAllowance || 0,
      isRetired: employee.isRetired,
      isColaborador: employee.contractType === 'colaborador',
    });

    return result.netSalary;
  };

  const isWarehouseLoss = formData.type === 'warehouse_loss';

  const employeeNetSalary = useMemo(
    () => (formData.employeeId ? getEmployeeNetSalary(formData.employeeId) : 0),
    [formData.employeeId, employees]
  );

  const warehouseLossMaxMonthly = useMemo(
    () => Math.round(employeeNetSalary * WAREHOUSE_LOSS_MAX_RATE),
    [employeeNetSalary]
  );

  const editInstallments = useMemo(
    () =>
      calculateInstallments({
        type: formData.type as DeductionType,
        totalAmount: formData.totalAmount,
        monthlyPrestacao: editMonthlyPrestacao,
        manualOverride,
        warehouseCap: warehouseLossMaxMonthly,
      }),
    [
      formData.type,
      formData.totalAmount,
      editMonthlyPrestacao,
      manualOverride,
      warehouseLossMaxMonthly,
    ]
  );

  const monthlyAmount = useMemo(
    () =>
      effectiveMonthlyAmount({
        type: formData.type as DeductionType,
        totalAmount: formData.totalAmount,
        monthlyPrestacao: editMonthlyPrestacao,
        manualOverride,
        warehouseCap: warehouseLossMaxMonthly,
      }),
    [
      formData.type,
      formData.totalAmount,
      editMonthlyPrestacao,
      manualOverride,
      warehouseLossMaxMonthly,
    ]
  );

  const lastEditInstallmentAmount = useMemo(() => {
    if (editInstallments > 1 && formData.totalAmount > 0 && monthlyAmount > 0) {
      return Math.max(0, formData.totalAmount - monthlyAmount * (editInstallments - 1));
    }
    return monthlyAmount;
  }, [editInstallments, formData.totalAmount, monthlyAmount]);

  const exceedsLimit =
    isWarehouseLoss &&
    manualOverride &&
    editMonthlyPrestacao > 0 &&
    warehouseLossMaxMonthly > 0 &&
    editMonthlyPrestacao > warehouseLossMaxMonthly;

  const resetForm = () => {
    setFormData({
      employeeId: '',
      type: 'salary_advance',
      description: '',
      totalAmount: 0,
      date: new Date().toISOString().split('T')[0],
      installments: 1,
      schedulingMode: 'parallel',
    });
    setEditMonthlyPrestacao(0);
    setManualOverride(false);
  };

  const handleOpenAddDeduction = () => {
    if (!hasPermission('deductions.create')) {
      toast.error(language === 'pt' ? 'Sem permissão para criar deduções' : 'No permission to create deductions');
      return;
    }
    setIsBatchRegisterOpen(false);
    setIsAddDialogOpen(true);
  };

  const handleOpenBatchRegister = () => {
    if (!hasPermission('deductions.create')) {
      toast.error(language === 'pt' ? 'Sem permissão para criar deduções' : 'No permission to create deductions');
      return;
    }
    setIsAddDialogOpen(false);
    setIsBatchRegisterOpen(true);
  };

  const handleEditClick = (deduction: Deduction) => {
    if (!hasPermission('deductions.edit')) {
      toast.error(language === 'pt' ? 'Sem permissão para editar deduções' : 'No permission to edit deductions');
      return;
    }
    setEditingDeduction(deduction);
    setFormData({
      employeeId: deduction.employeeId,
      type: deduction.type,
      description: deduction.description,
      totalAmount: deduction.totalAmount,
      date: deduction.date,
      installments: deduction.installments || 1,
      deductFromPeriodId: deduction.deductFromPeriodId,
      schedulingMode: resolveSchedulingMode(deduction),
    });
    // Keep the stored monthly amount — never derive it as total÷installments on open/save.
    setEditMonthlyPrestacao(
      deduction.amount > 0 && deduction.amount !== deduction.totalAmount
        ? deduction.amount
        : deduction.installments > 1
          ? deduction.totalAmount / deduction.installments
          : deduction.totalAmount
    );

    if (deduction.type === 'warehouse_loss') {
      setManualOverride(Boolean(deduction.ignoreWarehouseCap));
    } else {
      setManualOverride(false);
    }

    setIsEditDialogOpen(true);
  };

  const handleUpdateDeduction = async () => {
    if (!editingDeduction) return;
    if (!formData.totalAmount || !formData.description) {
      toast.error(language === 'pt' ? 'Preencha os campos obrigatórios' : 'Fill in required fields');
      return;
    }

    const needsMonthly =
      !isWarehouseLoss || manualOverride;
    if (needsMonthly && editMonthlyPrestacao <= 0) {
      toast.error(
        language === 'pt' ? 'Informe o valor da prestação mensal' : 'Enter the monthly installment amount'
      );
      return;
    }

    const normalizedInstallments = calculateInstallments({
      type: formData.type as DeductionType,
      totalAmount: formData.totalAmount,
      monthlyPrestacao: editMonthlyPrestacao,
      manualOverride,
      warehouseCap: warehouseLossMaxMonthly,
    });

    const newMonthlyAmount = effectiveMonthlyAmount({
      type: formData.type as DeductionType,
      totalAmount: formData.totalAmount,
      monthlyPrestacao: editMonthlyPrestacao,
      manualOverride,
      warehouseCap: warehouseLossMaxMonthly,
    });

    // Keep remaining from current row (history-reconciled); do not recompute as paid*newMonthly
    // (past installments may have been below the new monthly amount).
    const newRemainingAmount = Math.max(0, editingDeduction.remainingAmount);
    
    const patch: Partial<Deduction> = {
      employeeId: editingDeduction.installmentsPaid > 0 ? editingDeduction.employeeId : formData.employeeId,
      type: formData.type as DeductionType,
      description: formData.description,
      totalAmount: formData.totalAmount,
      amount: newMonthlyAmount,
      date: formData.date,
      installments: normalizedInstallments,
      remainingAmount: newRemainingAmount,
      isFullyPaid: newRemainingAmount <= 0.01,
      ignoreWarehouseCap: isWarehouseLoss ? manualOverride : false,
    };
    if (editingDeduction.installmentsPaid === 0 && !editingDeduction.isApplied) {
      const mode = formData.schedulingMode || defaultSchedulingModeForType(formData.type);
      const openOthers = deductions.filter(
        (d) =>
          d.id !== editingDeduction.id &&
          d.employeeId === formData.employeeId &&
          d.type === 'salary_advance' &&
          !d.isFullyPaid
      );
      if (formData.type === 'salary_advance' && mode === 'parallel' && openOthers.length > 0 && !formData.deductFromPeriodId) {
        toast.error(
          language === 'pt'
            ? 'Já existem adiantamentos em aberto. Escolha o mês de início na folha ou use a fila.'
            : 'Open advances already exist. Pick the payroll start month or use queue mode.'
        );
        return;
      }
      patch.deductFromPeriodId = formData.deductFromPeriodId || undefined;
      patch.schedulingMode = mode;
    }
    await updateDeduction(editingDeduction.id, patch);
    setIsEditDialogOpen(false);
    setEditingDeduction(null);
    resetForm();
    toast.success(language === 'pt' ? 'Desconto actualizado com sucesso!' : 'Deduction updated successfully!');
  };

  const handleDelete = (deduction: Deduction) => {
    if (!hasPermission('deductions.delete')) {
      toast.error(language === 'pt' ? 'Sem permissão para eliminar deduções' : 'No permission to delete deductions');
      return;
    }
    deleteDeduction(deduction.id);
    toast.success(language === 'pt' ? 'Desconto removido' : 'Deduction removed');
  };

  const getEmployee = (id: string) => employees.find(e => e.id === id);

  const monthNames = language === 'pt'
    ? ['Janeiro','Fevereiro','Março','Abril','Maio','Junho','Julho','Agosto','Setembro','Outubro','Novembro','Dezembro']
    : ['January','February','March','April','May','June','July','August','September','October','November','December'];

  const getPeriodLabel = (periodId?: string) =>
    formatPeriodLabel(periodId, periods, monthNames);

  const getBranchName = (branchId?: string) => {
    if (!branchId) return '—';
    return allBranches.find((b) => b.id === branchId)?.name ?? '—';
  };

  const formatDeductionDate = (dateStr?: string) => {
    if (!dateStr) return '—';
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime())) return '—';
    return format(d, 'dd/MM/yyyy', { locale: pt });
  };

  const getAppliedPeriodLabel = (deduction: Deduction) => {
    if (deduction.payrollPeriodId) {
      const label = getPeriodLabel(deduction.payrollPeriodId);
      if (
        label &&
        deduction.installmentsPaid > 0 &&
        !deduction.isFullyPaid &&
        deduction.installments > 1
      ) {
        return language === 'pt' ? `Últ.: ${label}` : `Last: ${label}`;
      }
      return label || '—';
    }
    if (deduction.deductFromPeriodId && deduction.installmentsPaid === 0) {
      const start = getPeriodLabel(deduction.deductFromPeriodId);
      return language === 'pt' ? `Início: ${start}` : `Starts: ${start}`;
    }
    if (deduction.installmentsPaid > 0) {
      return language === 'pt' ? 'Parcial' : 'Partial';
    }
    return language === 'pt' ? 'Pendente' : 'Pending';
  };

  const selectablePayrollMonths = useMemo(
    () => buildSelectablePayrollMonths(periods, monthNames),
    [periods, monthNames]
  );

  /** Actions pinned left — visible without horizontal scroll on small screens */
  const actionsHeadClass =
    'sticky left-0 z-20 w-[76px] min-w-[76px] max-w-[76px] border-r bg-muted text-center shadow-[4px_0_12px_-10px_rgba(0,0,0,0.12)]';
  const actionsCellClass =
    'sticky left-0 z-10 w-[76px] min-w-[76px] max-w-[76px] border-r bg-background text-center shadow-[4px_0_8px_-8px_rgba(0,0,0,0.08)] group-hover:bg-muted/50';
  const tableCompactClass =
    'w-full table-fixed text-sm [&_th]:px-2 [&_th]:py-2 [&_td]:px-2 [&_td]:py-2';

  const ptLang = language === 'pt';
  const addDeductionLabel = ptLang ? 'Novo Desconto' : 'New Deduction';

  const listStats = useMemo(
    () => ({
      totalPending,
      advances: deductions.filter((d) => {
        if (d.type !== 'salary_advance' || d.isFullyPaid) return false;
        const emp = employees.find((e) => e.id === d.employeeId);
        return emp?.status !== 'terminated';
      }).length,
      warehouse: deductions.filter((d) => {
        if (d.type !== 'warehouse_loss' || d.isFullyPaid) return false;
        const emp = employees.find((e) => e.id === d.employeeId);
        return emp?.status !== 'terminated';
      }).length,
      completed: deductions.filter((d) => d.isFullyPaid).length,
      showing: filteredDeductions.length,
    }),
    [deductions, totalPending, filteredDeductions.length, employees]
  );

  const hasActiveFilters =
    searchQuery.trim() !== '' ||
    filterType !== 'all' ||
    filterStatus !== 'all' ||
    filterEmployee !== 'all' ||
    filterBranch !== 'all';

  const clearFilters = () => {
    setSearchQuery('');
    setFilterType('all');
    setFilterStatus('all');
    setFilterEmployee('all');
    setFilterBranch('all');
  };

  const handleExportExcel = async () => {
    if (filteredDeductions.length === 0) {
      toast.error(ptLang ? 'Nenhuma dedução para exportar' : 'No deductions to export');
      return;
    }
    const selectedEmployee = filterEmployee !== 'all'
      ? employees.find((e) => e.id === filterEmployee)
      : undefined;
    const selectedEmployeeName = selectedEmployee
      ? `${selectedEmployee.firstName} ${selectedEmployee.lastName}`.trim()
      : undefined;
    const statusLabel =
      filterStatus === 'pending'
        ? (ptLang ? 'Em curso' : 'In progress')
        : filterStatus === 'exited'
          ? (ptLang ? 'Ex-funcionários' : 'Left company')
          : filterStatus === 'paid'
            ? (ptLang ? 'Pagos' : 'Paid')
            : (ptLang ? 'Todos os estados' : 'All statuses');
    const typeLabel =
      filterType === 'all'
        ? (ptLang ? 'Todos os tipos' : 'All types')
        : getDeductionTypeLabel(filterType as DeductionType, language);
    const branchLabel =
      filterBranch === 'all'
        ? (ptLang ? 'Todas as filiais' : 'All branches')
        : (allBranches.find((b) => b.id === filterBranch)?.name || filterBranch);

    setIsExportingExcel(true);
    try {
      await exportDeductionsRegisterToXlsx({
        deductions: filteredDeductions,
        employees,
        branches: allBranches,
        periods,
        monthNames,
        language,
        companyName: settings.companyName,
        companyNif: settings.nif,
        companyAddress: [settings.address, settings.city].filter(Boolean).join(', '),
        selectedEmployeeName,
        filters: {
          typeLabel,
          statusLabel,
          employeeLabel: selectedEmployeeName || (ptLang ? 'Todos os funcionários' : 'All employees'),
          branchLabel,
          searchLabel: searchQuery.trim(),
        },
      });
      toast.success(ptLang ? 'Excel de descontos exportado' : 'Deductions Excel exported');
    } catch (error) {
      console.error('[Deductions] Excel export failed:', error);
      toast.error(ptLang ? 'Não foi possível exportar o Excel' : 'Could not export Excel');
    } finally {
      setIsExportingExcel(false);
    }
  };

  const deductionTypes: { value: DeductionType; icon: typeof Wallet }[] = [
    { value: 'salary_advance', icon: Wallet },
    { value: 'warehouse_loss', icon: Package },
    { value: 'unjustified_absence', icon: Wallet },
    { value: 'disciplinary', icon: Wallet },
    { value: 'other', icon: Wallet },
  ];

  const activeEmployees = useMemo(() => employees.filter(e => e.status === 'active' || e.status === 'on_leave'), [employees]);
  const filterEmployees = useMemo(
    () =>
      [...employees].sort((a, b) =>
        `${a.firstName} ${a.lastName}`.localeCompare(`${b.firstName} ${b.lastName}`, 'pt')
      ),
    [employees]
  );

  // Inline form fields
  const deductionFormFields = (
    <div className="grid gap-4 py-4">
      {/* Searchable Employee Combobox */}
      <div className="space-y-2">
        <Label>{language === 'pt' ? 'Funcionário *' : 'Employee *'}</Label>
        <EmployeeSearchSelect
          employees={activeEmployees}
          value={formData.employeeId}
          onSelect={(id) => setFormData(prev => ({ ...prev, employeeId: id }))}
          disabled={!!editingDeduction}
        />
      </div>
      <div className="space-y-2">
        <Label>{language === 'pt' ? 'Tipo de Desconto *' : 'Deduction Type *'}</Label>
        <Select 
          value={formData.type} 
          onValueChange={(v) => {
            setFormData(prev => ({ ...prev, type: v as DeductionType }));
            setManualOverride(false);
          }}
        >
          <SelectTrigger><SelectValue /></SelectTrigger>
          <SelectContent>
            {deductionTypes.map(({ value }) => (
              <SelectItem key={value} value={value}>
                {getDeductionTypeLabel(value, language)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {isEditDialogOpen &&
        editingDeduction &&
        editingDeduction.installmentsPaid === 0 &&
        !editingDeduction.isApplied && (
        <div className="space-y-2 p-3 rounded-lg border bg-muted/30">
          <Label className="text-sm font-medium">
            {language === 'pt' ? 'Como descontar na folha' : 'How to deduct on payroll'}
          </Label>
          <RadioGroup
            value={formData.schedulingMode || defaultSchedulingModeForType(formData.type || 'salary_advance')}
            onValueChange={(v) =>
              setFormData((prev) => ({ ...prev, schedulingMode: v as DeductionSchedulingMode }))
            }
            className="space-y-2"
          >
            <div className="flex items-start gap-2">
              <RadioGroupItem value="parallel" id="edit-sched-parallel" className="mt-0.5" />
              <Label htmlFor="edit-sched-parallel" className="text-xs font-normal cursor-pointer leading-snug">
                {language === 'pt' ? 'Neste mês — junto com outros' : 'This month — together with others'}
              </Label>
            </div>
            <div className="flex items-start gap-2">
              <RadioGroupItem value="sequential" id="edit-sched-sequential" className="mt-0.5" />
              <Label htmlFor="edit-sched-sequential" className="text-xs font-normal cursor-pointer leading-snug">
                {language === 'pt' ? 'Um de cada vez — fila' : 'One at a time — queue'}
              </Label>
            </div>
          </RadioGroup>
        </div>
      )}

      <div className={cn("p-3 bg-primary/5 border border-primary/20 rounded-lg space-y-2", !(isWarehouseLoss && formData.employeeId) && "hidden")}>
        <div className="flex items-center gap-2 text-sm font-medium text-primary">
          <Info className="h-4 w-4" />
          {language === 'pt' ? 'Lei Geral do Trabalho - Art. 25%' : 'Labor Law - 25% Rule'}
        </div>
        <div className="text-xs text-muted-foreground space-y-1">
          <p>
            {language === 'pt'
              ? 'A dedução máxima por perda de armazém é 25% do salário líquido mensal.'
              : 'Maximum warehouse loss deduction is 25% of monthly net salary.'}
          </p>
          <div className="flex justify-between">
            <span>{language === 'pt' ? 'Salário Líquido:' : 'Net Salary:'}</span>
            <span className="font-semibold">{formatAOA(employeeNetSalary)}</span>
          </div>
          <div className="flex justify-between">
            <span>{language === 'pt' ? 'Máximo mensal (25%):' : 'Monthly max (25%):'}</span>
            <span className="font-semibold text-primary">{formatAOA(warehouseLossMaxMonthly)}</span>
          </div>
        </div>
        <div className="flex items-center justify-between pt-2 border-t border-primary/10">
          <Label htmlFor="manual-override-edit" className="text-xs cursor-pointer">
            {language === 'pt' ? 'Valor personalizado (ignorar 25%)' : 'Custom amount (override 25%)'}
          </Label>
          <Switch
            id="manual-override-edit"
            checked={manualOverride}
            onCheckedChange={(checked) => {
              setManualOverride(checked);
              if (checked && formData.totalAmount > 0 && editMonthlyPrestacao <= 0) {
                setEditMonthlyPrestacao(formData.totalAmount);
              }
            }}
          />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div className="space-y-2">
          <Label>
            {isWarehouseLoss
              ? (language === 'pt' ? 'Valor da Perda (AOA) *' : 'Loss Amount (AOA) *')
              : (language === 'pt' ? 'Valor Total (AOA) *' : 'Total Amount (AOA) *')}
          </Label>
          <Input
            type="number"
            value={formData.totalAmount}
            onChange={(e) => setFormData(prev => ({ ...prev, totalAmount: Number(e.target.value) }))}
          />
        </div>
        <div className="space-y-2">
          <Label>{language === 'pt' ? 'Data' : 'Date'}</Label>
          <Input
            type="date"
            value={formData.date}
            onChange={(e) => setFormData(prev => ({ ...prev, date: e.target.value }))}
          />
        </div>
      </div>

      {isEditDialogOpen &&
        editingDeduction &&
        editingDeduction.installmentsPaid === 0 &&
        !editingDeduction.isApplied && (
        <div className="space-y-2">
          <Label>
            {language === 'pt' ? 'Iniciar desconto na folha de (opcional)' : 'Start deduction on payroll (optional)'}
          </Label>
          <Select
            value={formData.deductFromPeriodId || '__none__'}
            onValueChange={(v) =>
              setFormData((prev) => ({
                ...prev,
                deductFromPeriodId: v === '__none__' ? undefined : v,
              }))
            }
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__none__">
                {language === 'pt' ? 'Padrão (regras habituais)' : 'Default (usual rules)'}
              </SelectItem>
              {selectablePayrollMonths.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {/* Monthly prestação first (same as create) — installments are derived, never force equal split */}
      <div className={cn('space-y-2', isWarehouseLoss && !manualOverride && 'hidden')}>
        <Label>{language === 'pt' ? 'Prestação mensal (AOA) *' : 'Monthly installment (AOA) *'}</Label>
        <Input
          type="number"
          min={0}
          value={editMonthlyPrestacao || ''}
          onChange={(e) => setEditMonthlyPrestacao(Math.max(0, Number(e.target.value)))}
          placeholder={language === 'pt' ? 'Ex: 150000' : 'E.g.: 150000'}
        />
        <p className="text-xs text-muted-foreground">
          {language === 'pt'
            ? 'Este valor é o que sai na folha. O número de meses é calculado a partir do total.'
            : 'This is what hits payroll. Month count is calculated from the total.'}
        </p>
      </div>

      <div className="space-y-2">
        <Label>{language === 'pt' ? 'Número de Prestações' : 'Number of Installments'}</Label>
        <div className="flex items-center gap-2">
          <Input type="number" value={editInstallments} readOnly className="bg-muted" />
          <Badge variant="outline" className="whitespace-nowrap text-xs">
            {isWarehouseLoss && !manualOverride
              ? language === 'pt'
                ? 'Auto (25%)'
                : 'Auto (25%)'
              : language === 'pt'
                ? 'Auto'
                : 'Auto'}
          </Badge>
        </div>
      </div>

      {formData.totalAmount > 0 && monthlyAmount > 0 && (
        <div className={cn('p-3 rounded-lg', exceedsLimit ? 'bg-destructive/10 border border-destructive/20' : 'bg-muted')}>
          {exceedsLimit && (
            <div className="flex items-center gap-2 text-sm text-destructive mb-2">
              <AlertTriangle className="h-4 w-4" />
              {language === 'pt'
                ? 'Valor mensal excede o limite de 25%!'
                : 'Monthly amount exceeds 25% limit!'}
            </div>
          )}
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">
              {language === 'pt' ? 'Desconto mensal:' : 'Monthly deduction:'}
            </span>
            <span className={cn('font-semibold', exceedsLimit ? 'text-destructive' : 'text-foreground')}>
              {formatAOA(monthlyAmount)}
            </span>
          </div>
          {editInstallments > 1 && (
            <>
              <div className="flex justify-between text-sm mt-1">
                <span className="text-muted-foreground">
                  {language === 'pt' ? 'Durante:' : 'Over:'}
                </span>
                <span className="font-medium">
                  {editInstallments} {language === 'pt' ? 'meses' : 'months'}
                </span>
              </div>
              {Math.abs(lastEditInstallmentAmount - monthlyAmount) > 1 && (
                <div className="flex justify-between text-sm mt-1">
                  <span className="text-muted-foreground">
                    {language === 'pt' ? 'Última prestação:' : 'Last installment:'}
                  </span>
                  <span className="font-medium">{formatAOA(lastEditInstallmentAmount)}</span>
                </div>
              )}
            </>
          )}
        </div>
      )}

      <div className="space-y-2">
        <Label>{language === 'pt' ? 'Descrição *' : 'Description *'}</Label>
        <Textarea
          value={formData.description}
          onChange={(e) => setFormData(prev => ({ ...prev, description: e.target.value }))}
          placeholder={language === 'pt' ? 'Motivo do desconto...' : 'Reason for deduction...'}
        />
      </div>
    </div>
  );

  return (
    <TopNavLayout scrollable={false}>
      <div className={`${ATTENDANCE_PAGE} gap-2`}>
        <Tabs
          value={mainTab}
          onValueChange={(v) => {
            if (v === 'requests' && !canOpenAdvanceTab) return;
            setMainTab(v as 'register' | 'requests');
          }}
          className="flex flex-col min-h-0 flex-1 gap-2"
        >
          <div className="shrink-0 flex items-center gap-2 px-1">
            <Wallet className="h-4 w-4 text-primary shrink-0" />
            <span className="text-sm font-semibold shrink-0">{ptLang ? 'Deduções' : 'Deductions'}</span>
            <TabsList className="h-8">
              <TabsTrigger value="register" className="text-xs gap-1.5 h-7 px-3">
                <ListPlus className="h-3.5 w-3.5" />
                {ptLang ? 'Registo' : 'Register'}
              </TabsTrigger>
              {canOpenAdvanceTab && (
                <TabsTrigger value="requests" className="text-xs gap-1.5 h-7 px-3">
                  <FileText className="h-3.5 w-3.5" />
                  {ptLang ? 'Pedidos adiantamento' : 'Advance requests'}
                </TabsTrigger>
              )}
            </TabsList>
          </div>

          <TabsContent value="requests" className="flex-1 min-h-0 mt-0 data-[state=inactive]:hidden">
            <AdvanceRequestsPanel />
          </TabsContent>

          <TabsContent value="register" className="flex flex-col flex-1 min-h-0 mt-0 gap-2 data-[state=inactive]:hidden">
        {/* Toolbar */}
        <div className="shrink-0 rounded-xl border border-border/50 bg-card shadow-sm">
          <div className="flex flex-wrap items-center gap-2 px-3 py-2">
            <span className="text-[10px] text-muted-foreground shrink-0 hidden sm:inline">
              {ptLang ? 'Adiantamentos, perdas e outros descontos' : 'Advances, losses and other deductions'}
            </span>

            <div className="relative flex-1 min-w-[140px] max-w-[220px]">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                placeholder={ptLang ? 'Nome ou descrição...' : 'Name or description...'}
                className="pl-8 h-8 text-xs"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>

            <Select value={filterType} onValueChange={(v) => setFilterType(v as DeductionType | 'all')}>
              <SelectTrigger className="h-8 w-[150px] text-xs shrink-0">
                <SelectValue placeholder={ptLang ? 'Tipo' : 'Type'} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{ptLang ? 'Todos os tipos' : 'All types'}</SelectItem>
                <SelectItem value="salary_advance">{getDeductionTypeLabel('salary_advance', language)}</SelectItem>
                <SelectItem value="warehouse_loss">{getDeductionTypeLabel('warehouse_loss', language)}</SelectItem>
                <SelectItem value="unjustified_absence">{getDeductionTypeLabel('unjustified_absence', language)}</SelectItem>
                <SelectItem value="disciplinary">{getDeductionTypeLabel('disciplinary', language)}</SelectItem>
                <SelectItem value="other">{getDeductionTypeLabel('other', language)}</SelectItem>
              </SelectContent>
            </Select>

            <Select value={filterStatus} onValueChange={setFilterStatus}>
              <SelectTrigger className="h-8 w-[120px] text-xs shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{ptLang ? 'Todos estados' : 'All statuses'}</SelectItem>
                <SelectItem value="pending">{ptLang ? 'Em curso' : 'In progress'}</SelectItem>
                <SelectItem value="exited">{ptLang ? 'Ex-funcionários' : 'Left company'}</SelectItem>
                <SelectItem value="paid">{ptLang ? 'Pagos' : 'Paid'}</SelectItem>
              </SelectContent>
            </Select>

            <Select value={filterEmployee} onValueChange={setFilterEmployee}>
              <SelectTrigger className="h-8 w-[160px] text-xs shrink-0">
                <SelectValue placeholder={ptLang ? 'Funcionário' : 'Employee'} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{ptLang ? 'Todos funcionários' : 'All employees'}</SelectItem>
                {filterEmployees.map((emp) => (
                  <SelectItem key={emp.id} value={emp.id}>
                    {emp.firstName} {emp.lastName}
                    {emp.status === 'terminated' ? (ptLang ? ' (saído)' : ' (left)') : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <MapPin className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <Select value={filterBranch} onValueChange={setFilterBranch}>
              <SelectTrigger className="h-8 w-[140px] text-xs shrink-0">
                <SelectValue placeholder={ptLang ? 'Filial' : 'Branch'} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{ptLang ? 'Todas filiais' : 'All branches'}</SelectItem>
                {activeBranches.map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {hasActiveFilters && (
              <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={clearFilters}>
                {ptLang ? 'Limpar' : 'Clear'}
              </Button>
            )}

            <div className="ml-auto flex items-center gap-2 shrink-0">
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs shrink-0"
                onClick={() => void handleExportExcel()}
                disabled={isExportingExcel}
              >
                <FileSpreadsheet className="h-3.5 w-3.5 mr-1" />
                {isExportingExcel
                  ? (ptLang ? 'A exportar...' : 'Exporting...')
                  : (ptLang ? 'Excel' : 'Excel')}
              </Button>
              {hasPermission('deductions.create') && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs shrink-0"
                    onClick={handleOpenBatchRegister}
                  >
                    <ListPlus className="h-3.5 w-3.5 mr-1" />
                    {ptLang ? 'Registar em lote' : 'Batch register'}
                  </Button>
                  <Button size="sm" className="h-8 text-xs shrink-0" onClick={handleOpenAddDeduction}>
                    <Plus className="h-3.5 w-3.5 mr-1" />
                    {addDeductionLabel}
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>

        {hasPermission('deductions.create') && (
          <>
            <DeductionFormDialog open={isAddDialogOpen} onOpenChange={setIsAddDialogOpen} />
            <DeductionBatchRegister open={isBatchRegisterOpen} onClose={() => setIsBatchRegisterOpen(false)} />
          </>
        )}

        {/* KPIs */}
        <div className="shrink-0 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
          {[
            {
              label: ptLang ? 'Pendente' : 'Pending',
              value: formatAOA(listStats.totalPending),
              tone: 'text-destructive',
            },
            {
              label: ptLang ? 'Adiantamentos' : 'Advances',
              value: String(listStats.advances),
              tone: 'text-foreground',
            },
            {
              label: ptLang ? 'Perdas armazém' : 'Warehouse',
              value: String(listStats.warehouse),
              tone: 'text-foreground',
            },
            {
              label: ptLang ? 'Concluídos' : 'Completed',
              value: String(listStats.completed),
              tone: 'text-emerald-600 dark:text-emerald-400',
            },
            {
              label: ptLang ? 'Na lista' : 'Showing',
              value: String(listStats.showing),
              tone: 'text-muted-foreground',
            },
          ].map((kpi) => (
            <div
              key={kpi.label}
              className="rounded-lg border border-border/50 bg-card px-3 py-2 shadow-sm"
            >
              <p className="text-[10px] text-muted-foreground truncate">{kpi.label}</p>
              <p className={cn('text-sm font-semibold tabular-nums truncate', kpi.tone)}>{kpi.value}</p>
            </div>
          ))}
        </div>

        {/* Table */}
        <div className="flex-1 min-h-0 overflow-hidden">
          <AttendanceTablePanel
            toolbar={
              <span className="text-xs text-muted-foreground">
                {listStats.showing}{' '}
                {ptLang
                  ? listStats.showing === 1
                    ? 'dedução'
                    : 'deduções'
                  : listStats.showing === 1
                    ? 'deduction'
                    : 'deductions'}
              </span>
            }
          >
            <table className={cn('w-full caption-bottom', tableCompactClass)}>
              <thead className={ATTENDANCE_THEAD}>
                <tr>
                  <th className={cn(ATTENDANCE_TH, ATTENDANCE_TH_CENTER, actionsHeadClass)}>
                    {t.common.actions}
                  </th>
                  <th className={cn(ATTENDANCE_TH, 'w-[18%]')}>{ptLang ? 'Funcionário' : 'Employee'}</th>
                  <th className={cn(ATTENDANCE_TH, 'hidden xl:table-cell w-[8%]')}>{ptLang ? 'Filial' : 'Branch'}</th>
                  <th className={cn(ATTENDANCE_TH, 'w-[10%]')}>{ptLang ? 'Tipo' : 'Type'}</th>
                  <th className={cn(ATTENDANCE_TH, 'w-[16%]')}>{ptLang ? 'Descrição' : 'Description'}</th>
                  <th className={cn(ATTENDANCE_TH, 'w-[8%] whitespace-nowrap')}>{ptLang ? 'Data' : 'Date'}</th>
                  <th className={cn(ATTENDANCE_TH_RIGHT, 'w-[9%] whitespace-nowrap')}>{ptLang ? 'Total' : 'Total'}</th>
                  <th className={cn(ATTENDANCE_TH_RIGHT, 'w-[9%] whitespace-nowrap')}>{ptLang ? 'Mensal' : 'Monthly'}</th>
                  <th className={cn(ATTENDANCE_TH_RIGHT, 'w-[9%] whitespace-nowrap')}>{ptLang ? 'Rest.' : 'Rem.'}</th>
                  <th className={cn(ATTENDANCE_TH, 'w-[8%]')}>{ptLang ? 'Prog.' : 'Prog.'}</th>
                  <th className={cn(ATTENDANCE_TH, 'w-[10%]')}>{ptLang ? 'Período' : 'Period'}</th>
                  <th className={cn(ATTENDANCE_TH, 'w-[9%]')}>{t.common.status}</th>
                </tr>
              </thead>
              <tbody className={ATTENDANCE_TBODY}>
                {filteredDeductions.length === 0 ? (
                  <tr>
                    <td colSpan={12} className={cn(ATTENDANCE_TD, 'text-center py-10 text-muted-foreground')}>
                      {ptLang ? 'Nenhuma dedução encontrada' : 'No deductions found'}
                    </td>
                  </tr>
                ) : (
                  filteredDeductions.map((deduction) => {
                    const employee = getEmployee(deduction.employeeId);
                    const progressPercent =
                      deduction.installments > 0
                        ? Math.min(
                            100,
                            Math.max(0, ((deduction.installmentsPaid ?? 0) / deduction.installments) * 100)
                          )
                        : 0;

                    return (
                      <tr key={deduction.id} className="group">
                        <td className={cn(ATTENDANCE_TD, actionsCellClass)}>
                          <div className="flex items-center justify-center gap-0.5">
                            {hasPermission('deductions.edit') && (
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 shrink-0"
                                onClick={() => handleEditClick(deduction)}
                                title={ptLang ? 'Editar' : 'Edit'}
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </Button>
                            )}
                            {hasPermission('deductions.delete') && (
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 shrink-0"
                                onClick={() => handleDelete(deduction)}
                                title={ptLang ? 'Apagar' : 'Delete'}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            )}
                            {!hasPermission('deductions.edit') && !hasPermission('deductions.delete') && (
                              <span className="text-xs text-muted-foreground">—</span>
                            )}
                          </div>
                        </td>
                        <td className={ATTENDANCE_TD}>
                          <div
                            className="font-medium truncate text-xs"
                            title={employee ? `${employee.firstName} ${employee.lastName}` : undefined}
                          >
                            {employee ? `${employee.firstName} ${employee.lastName}` : 'N/A'}
                          </div>
                          <div className="text-[10px] text-muted-foreground truncate">
                            {employee?.department}
                            {employee?.branchId && (
                              <span className="xl:hidden"> · {getBranchName(employee.branchId)}</span>
                            )}
                          </div>
                        </td>
                        <td className={cn(ATTENDANCE_TD, 'hidden xl:table-cell text-xs truncate')}>
                          {getBranchName(employee?.branchId)}
                        </td>
                        <td className={ATTENDANCE_TD}>
                          <Badge
                            variant={deduction.type === 'salary_advance' ? 'default' : 'secondary'}
                            className="text-[10px] whitespace-nowrap"
                          >
                            {getDeductionTypeLabel(deduction.type, language) || deduction.type}
                          </Badge>
                        </td>
                        <td className={cn(ATTENDANCE_TD, 'truncate text-xs')} title={deduction.description}>
                          {deduction.description}
                        </td>
                        <td className={cn(ATTENDANCE_TD, 'whitespace-nowrap text-xs')}>
                          {formatDeductionDate(deduction.date)}
                        </td>
                        <td className={cn(ATTENDANCE_TD, 'text-right font-mono text-xs whitespace-nowrap')}>
                          {formatAOA(deduction.totalAmount)}
                        </td>
                        <td className={cn(ATTENDANCE_TD, 'text-right font-mono text-xs whitespace-nowrap')}>
                          {formatAOA(deduction.amount)}
                        </td>
                        <td
                          className={cn(
                            ATTENDANCE_TD,
                            'text-right font-mono text-xs text-destructive whitespace-nowrap'
                          )}
                        >
                          {formatAOA(deduction.remainingAmount)}
                        </td>
                        <td className={ATTENDANCE_TD}>
                          <div className="space-y-0.5">
                            <div className="text-[10px] text-muted-foreground text-center">
                              {deduction.installmentsPaid}/{deduction.installments}
                            </div>
                            <Progress value={progressPercent} className="h-1.5" />
                          </div>
                        </td>
                        <td className={cn(ATTENDANCE_TD, 'text-xs truncate')} title={getAppliedPeriodLabel(deduction)}>
                          {getAppliedPeriodLabel(deduction)}
                        </td>
                        <td className={ATTENDANCE_TD}>
                          {deduction.isFullyPaid ? (
                            <Badge variant="outline" className="text-green-600 text-[10px]">
                              <CheckCircle className="h-3 w-3 mr-0.5" />
                              {ptLang ? 'Pago' : 'Paid'}
                            </Badge>
                          ) : (
                            <Badge variant="secondary" className="text-[10px]">
                              {ptLang ? 'Em curso' : 'In progress'}
                            </Badge>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </AttendanceTablePanel>
        </div>

        {/* Edit Dialog */}
        <Dialog open={isEditDialogOpen} onOpenChange={(open) => {
          setIsEditDialogOpen(open);
          if (!open) {
            setEditingDeduction(null);
            resetForm();
          }
        }}>
          <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{language === 'pt' ? 'Editar Desconto' : 'Edit Deduction'}</DialogTitle>
            </DialogHeader>
            {deductionFormFields}
            {editingDeduction && editingDeduction.installmentsPaid > 0 && (
              <div className="p-3 bg-amber-50 dark:bg-amber-900/20 rounded-lg text-sm text-amber-700 dark:text-amber-300">
                {language === 'pt' 
                  ? `Atenção: ${editingDeduction.installmentsPaid} prestação(ões) já foram pagas.`
                  : `Note: ${editingDeduction.installmentsPaid} installment(s) have already been paid.`}
              </div>
            )}
            <div className="sticky bottom-0 bg-background pt-3 border-t">
              <Button onClick={handleUpdateDeduction} className="w-full">
                {language === 'pt' ? 'Guardar Alterações' : 'Save Changes'}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
          </TabsContent>
        </Tabs>
      </div>
    </TopNavLayout>
  );
}
