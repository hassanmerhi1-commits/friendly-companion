/**
 * Deductions register → print-ready Excel workbook.
 * One row per deduction register.
 */

import ExcelJS from 'exceljs';
import { getDeductionTypeLabel } from '@/stores/deduction-store';
import { formatPeriodLabel, resolveSchedulingMode } from '@/lib/salary-advance-scheduling';
import type { Deduction, DeductionType } from '@/types/deduction';
import type { Employee } from '@/types/employee';
import type { Branch } from '@/types/branch';
import type { PayrollPeriod } from '@/types/payroll';

const NAVY = 'FF1F4E79';
const NAVY_SOFT = 'FF2B579A';
const WHITE = 'FFFFFFFF';
const MUTED = 'FF4B5563';
const LINE = 'FFB7C3D4';
const ALT_ROW = 'FFF4F7FB';
const KPI_FILL = 'FFE8EEF7';
const TOTAL_FILL = 'FFD6E3F0';
const GROUP_FILL = 'FF1F4E79';
const SUBTOTAL_FILL = 'FFEAF1F8';
const REMAINING_RED = 'FF9B1C1C';
const PAID_GREEN = 'FF166534';
const TITLE_BAND = 'FF0F2C4C';

const THIN: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: LINE } },
  left: { style: 'thin', color: { argb: LINE } },
  bottom: { style: 'thin', color: { argb: LINE } },
  right: { style: 'thin', color: { argb: LINE } },
};

const MONEY_FMT = '#,##0.00';
const DATE_FMT = 'DD/MM/YYYY';

export interface DeductionsRegisterFilters {
  typeLabel: string;
  statusLabel: string;
  employeeLabel: string;
  branchLabel: string;
  searchLabel: string;
}

export interface DeductionsRegisterExportInput {
  deductions: Deduction[];
  employees: Employee[];
  branches: Branch[];
  periods: PayrollPeriod[];
  monthNames: string[];
  language: string;
  companyName?: string;
  companyNif?: string;
  companyAddress?: string;
  filters: DeductionsRegisterFilters;
  selectedEmployeeName?: string;
}

interface DetailRow {
  employeeId: string;
  employeeNumber: string;
  employeeName: string;
  bi: string;
  department: string;
  branchName: string;
  employeeStatus: string;
  typeLabel: string;
  description: string;
  date: Date | null;
  totalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  monthlyAmount: number;
  installmentsPaid: number;
  installments: number;
  periodLabel: string;
  schedulingLabel: string;
  registeredBy: string;
  statusLabel: string;
  isFullyPaid: boolean;
}

interface EmployeeSummary {
  employeeId: string;
  employeeNumber: string;
  employeeName: string;
  bi: string;
  department: string;
  branchName: string;
  employeeStatus: string;
  deductionCount: number;
  openCount: number;
  paidCount: number;
  totalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  monthlyOpen: number;
}

function isPt(language: string): boolean {
  return language === 'pt';
}

function parseDay(value?: string): Date | null {
  if (!value) return null;
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    // UTC midnight keeps the calendar day stable when ExcelJS writes the date.
    return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function paidOf(d: Deduction): number {
  return Math.max(0, (d.totalAmount || 0) - (d.remainingAmount || 0));
}

function employeeDisplayName(emp?: Employee): string {
  if (!emp) return '—';
  return `${emp.firstName || ''} ${emp.lastName || ''}`.trim() || '—';
}

function employeeStatusLabel(status: string | undefined, language: string): string {
  const pt = isPt(language);
  if (status === 'terminated') return pt ? 'Desligado' : 'Terminated';
  if (status === 'inactive') return pt ? 'Inactivo' : 'Inactive';
  if (status === 'on_leave') return pt ? 'De licença' : 'On leave';
  if (status === 'pending_approval') return pt ? 'Pendente' : 'Pending';
  return pt ? 'Activo' : 'Active';
}

function deductionStatusLabel(d: Deduction, emp: Employee | undefined, language: string): string {
  const pt = isPt(language);
  if (d.isFullyPaid) return pt ? 'Pago' : 'Paid';
  if (emp?.status === 'terminated') return pt ? 'Em dívida (saído)' : 'Outstanding (left)';
  if ((d.installmentsPaid || 0) > 0) return pt ? 'Parcial' : 'Partial';
  return pt ? 'Em curso' : 'In progress';
}

function periodLabelFor(
  d: Deduction,
  periods: PayrollPeriod[],
  monthNames: string[],
  language: string
): string {
  const pt = isPt(language);
  if (d.payrollPeriodId) {
    const label = formatPeriodLabel(d.payrollPeriodId, periods, monthNames);
    if (label && d.installmentsPaid > 0 && !d.isFullyPaid && d.installments > 1) {
      return pt ? `Últ.: ${label}` : `Last: ${label}`;
    }
    return label || '—';
  }
  if (d.deductFromPeriodId && d.installmentsPaid === 0) {
    const start = formatPeriodLabel(d.deductFromPeriodId, periods, monthNames);
    return start ? (pt ? `Início: ${start}` : `Starts: ${start}`) : '—';
  }
  if (d.installmentsPaid > 0) return pt ? 'Parcial' : 'Partial';
  return pt ? 'Pendente' : 'Pending';
}

function schedulingLabel(d: Deduction, language: string): string {
  const mode = resolveSchedulingMode(d);
  if (isPt(language)) return mode === 'sequential' ? 'Um de cada vez' : 'Neste mês';
  return mode === 'sequential' ? 'One at a time' : 'This month';
}

function sanitizeFilePart(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function applyPrintSetup(ws: ExcelJS.Worksheet, title: string, landscape = true): void {
  ws.pageSetup = {
    orientation: landscape ? 'landscape' : 'portrait',
    paperSize: 9,
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    horizontalCentered: true,
    margins: { left: 0.4, right: 0.4, top: 0.55, bottom: 0.5, header: 0.25, footer: 0.28 },
  };
  ws.headerFooter = {
    oddHeader: `&L&8${title}&R&8&D`,
    oddFooter: '&L&8PayrollAO&C&8&P / &N&R&8&A',
  };
  ws.properties.defaultRowHeight = 18;
}

function fillHeaderBand(
  ws: ExcelJS.Worksheet,
  colCount: number,
  input: DeductionsRegisterExportInput,
  reportTitle: string
): number {
  const pt = isPt(input.language);
  const issuedAt = new Date().toLocaleDateString('pt-AO');
  const company = input.companyName?.trim() || (pt ? 'Empresa' : 'Company');

  const rows: Array<{ text: string; size: number; bold: boolean; fill?: string; color?: string; height: number }> = [
    { text: company, size: 16, bold: true, fill: TITLE_BAND, color: WHITE, height: 28 },
    { text: reportTitle, size: 13, bold: true, fill: NAVY, color: WHITE, height: 22 },
    {
      text: [
        input.companyNif ? `NIF: ${input.companyNif}` : '',
        input.companyAddress || '',
      ]
        .filter(Boolean)
        .join('   •   ') || (pt ? 'Documento interno de conferência' : 'Internal check document'),
      size: 9,
      bold: false,
      fill: NAVY_SOFT,
      color: WHITE,
      height: 18,
    },
    {
      text: [
        `${pt ? 'Emitido' : 'Issued'}: ${issuedAt}`,
        `${pt ? 'Tipo' : 'Type'}: ${input.filters.typeLabel}`,
        `${pt ? 'Estado' : 'Status'}: ${input.filters.statusLabel}`,
        `${pt ? 'Funcionário' : 'Employee'}: ${input.filters.employeeLabel}`,
        `${pt ? 'Filial' : 'Branch'}: ${input.filters.branchLabel}`,
        input.filters.searchLabel
          ? `${pt ? 'Pesquisa' : 'Search'}: ${input.filters.searchLabel}`
          : '',
      ]
        .filter(Boolean)
        .join('   •   '),
      size: 9,
      bold: false,
      fill: KPI_FILL,
      color: MUTED,
      height: 20,
    },
  ];

  rows.forEach((item) => {
    const row = ws.addRow([item.text]);
    ws.mergeCells(row.number, 1, row.number, colCount);
    const cell = row.getCell(1);
    cell.font = { bold: item.bold, size: item.size, color: { argb: item.color || 'FF111827' }, name: 'Calibri' };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    if (item.fill) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: item.fill } };
    }
    row.height = item.height;
  });

  ws.addRow([]);
  return ws.lastRow?.number || rows.length + 1;
}

function styleHeaderRow(row: ExcelJS.Row, colCount: number): void {
  row.height = 26;
  for (let col = 1; col <= colCount; col++) {
    const cell = row.getCell(col);
    cell.font = { bold: true, size: 9, color: { argb: WHITE }, name: 'Calibri' };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = THIN;
  }
}

function styleDataCell(
  cell: ExcelJS.Cell,
  opts: { align?: ExcelJS.Alignment['horizontal']; money?: boolean; date?: boolean; wrap?: boolean }
): void {
  cell.font = { size: 9, name: 'Calibri', color: { argb: 'FF111827' } };
  cell.border = THIN;
  cell.alignment = {
    vertical: 'middle',
    horizontal: opts.align || 'left',
    wrapText: !!opts.wrap,
  };
  if (opts.money && typeof cell.value === 'number') cell.numFmt = MONEY_FMT;
  if (opts.date && cell.value instanceof Date) cell.numFmt = DATE_FMT;
}

function paintAlt(row: ExcelJS.Row, colCount: number, index: number): void {
  if (index % 2 === 0) return;
  for (let col = 1; col <= colCount; col++) {
    const cell = row.getCell(col);
    if (!cell.fill || (cell.fill as ExcelJS.FillPattern).fgColor?.argb === undefined) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ALT_ROW } };
    } else {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ALT_ROW } };
    }
  }
}

function styleTotalRow(row: ExcelJS.Row, colCount: number, moneyCols: number[]): void {
  row.height = 22;
  for (let col = 1; col <= colCount; col++) {
    const cell = row.getCell(col);
    cell.font = { bold: true, size: 9, name: 'Calibri' };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: TOTAL_FILL } };
    cell.border = {
      top: { style: 'double', color: { argb: NAVY } },
      left: { style: 'thin', color: { argb: LINE } },
      bottom: { style: 'double', color: { argb: NAVY } },
      right: { style: 'thin', color: { argb: LINE } },
    };
    cell.alignment = { vertical: 'middle', horizontal: moneyCols.includes(col) ? 'right' : 'left' };
    if (moneyCols.includes(col) && typeof cell.value === 'number') cell.numFmt = MONEY_FMT;
  }
}

function buildDetailRows(input: DeductionsRegisterExportInput): DetailRow[] {
  const employeeMap = new Map(input.employees.map((e) => [e.id, e]));
  const branchMap = new Map(input.branches.map((b) => [b.id, b.name]));

  const rows = input.deductions.map((d) => {
    const emp = employeeMap.get(d.employeeId);
    return {
      employeeId: d.employeeId,
      employeeNumber: emp?.employeeNumber || '—',
      employeeName: employeeDisplayName(emp),
      bi: emp?.bilheteIdentidade || '—',
      department: emp?.department || '—',
      branchName: emp?.branchId ? branchMap.get(emp.branchId) || '—' : '—',
      employeeStatus: employeeStatusLabel(emp?.status, input.language),
      typeLabel: getDeductionTypeLabel(d.type as DeductionType, input.language),
      description: d.description?.trim() || '—',
      date: parseDay(d.date) || parseDay(d.createdAt),
      totalAmount: d.totalAmount || 0,
      paidAmount: paidOf(d),
      remainingAmount: d.remainingAmount || 0,
      monthlyAmount: d.amount || 0,
      installmentsPaid: d.installmentsPaid || 0,
      installments: d.installments || 1,
      periodLabel: periodLabelFor(d, input.periods, input.monthNames, input.language),
      schedulingLabel: schedulingLabel(d, input.language),
      registeredBy: d.createdByName?.trim() || '—',
      statusLabel: deductionStatusLabel(d, emp, input.language),
      isFullyPaid: !!d.isFullyPaid,
    } satisfies DetailRow;
  });

  return rows.sort((a, b) => {
    const nameCmp = a.employeeName.localeCompare(b.employeeName, 'pt');
    if (nameCmp !== 0) return nameCmp;
    const dateA = a.date?.getTime() || 0;
    const dateB = b.date?.getTime() || 0;
    if (dateA !== dateB) return dateA - dateB;
    return a.typeLabel.localeCompare(b.typeLabel, 'pt');
  });
}

function buildEmployeeSummaries(rows: DetailRow[]): EmployeeSummary[] {
  const map = new Map<string, EmployeeSummary>();
  for (const row of rows) {
    const current = map.get(row.employeeId) || {
      employeeId: row.employeeId,
      employeeNumber: row.employeeNumber,
      employeeName: row.employeeName,
      bi: row.bi,
      department: row.department,
      branchName: row.branchName,
      employeeStatus: row.employeeStatus,
      deductionCount: 0,
      openCount: 0,
      paidCount: 0,
      totalAmount: 0,
      paidAmount: 0,
      remainingAmount: 0,
      monthlyOpen: 0,
    };
    current.deductionCount += 1;
    if (row.isFullyPaid) current.paidCount += 1;
    else {
      current.openCount += 1;
      current.monthlyOpen += row.monthlyAmount;
    }
    current.totalAmount += row.totalAmount;
    current.paidAmount += row.paidAmount;
    current.remainingAmount += row.remainingAmount;
    map.set(row.employeeId, current);
  }
  return Array.from(map.values()).sort((a, b) => a.employeeName.localeCompare(b.employeeName, 'pt'));
}

function addSummarySheet(
  wb: ExcelJS.Workbook,
  input: DeductionsRegisterExportInput,
  rows: DetailRow[],
  summaries: EmployeeSummary[]
): void {
  const pt = isPt(input.language);
  const colCount = 13;
  const ws = wb.addWorksheet(pt ? 'Resumo' : 'Summary');
  applyPrintSetup(ws, pt ? 'Resumo de descontos' : 'Deductions summary');

  ws.columns = [
    { width: 8 },
    { width: 28 },
    { width: 16 },
    { width: 16 },
    { width: 16 },
    { width: 12 },
    { width: 10 },
    { width: 10 },
    { width: 9 },
    { width: 15 },
    { width: 15 },
    { width: 15 },
    { width: 15 },
  ];

  fillHeaderBand(ws, colCount, input, pt ? 'RELATÓRIO DE DESCONTOS — RESUMO POR FUNCIONÁRIO' : 'DEDUCTIONS REPORT — EMPLOYEE SUMMARY');

  const totals = summaries.reduce(
    (acc, s) => ({
      employees: acc.employees + 1,
      records: acc.records + s.deductionCount,
      open: acc.open + s.openCount,
      total: acc.total + s.totalAmount,
      paid: acc.paid + s.paidAmount,
      remaining: acc.remaining + s.remainingAmount,
    }),
    { employees: 0, records: 0, open: 0, total: 0, paid: 0, remaining: 0 }
  );

  const kpiLabels = pt
    ? ['Funcionários', 'Registos', 'Em curso', 'Valor total (Kz)', 'Já descontado (Kz)', 'Por descontar (Kz)']
    : ['Employees', 'Records', 'Open', 'Total (Kz)', 'Deducted (Kz)', 'Remaining (Kz)'];
  const kpiValues: Array<string | number> = [
    totals.employees,
    totals.records,
    totals.open,
    totals.total,
    totals.paid,
    totals.remaining,
  ];

  const kpiLabelRow = ws.addRow([]);
  const kpiValueRow = ws.addRow([]);
  kpiLabels.forEach((label, i) => {
    const start = i * 2 + 1;
    const end = start + 1;
    ws.mergeCells(kpiLabelRow.number, start, kpiLabelRow.number, end);
    ws.mergeCells(kpiValueRow.number, start, kpiValueRow.number, end);
    const labelCell = kpiLabelRow.getCell(start);
    const valueCell = kpiValueRow.getCell(start);
    labelCell.value = label;
    valueCell.value = kpiValues[i];
    labelCell.font = { bold: true, size: 8, color: { argb: MUTED }, name: 'Calibri' };
    valueCell.font = { bold: true, size: 12, color: { argb: NAVY }, name: 'Calibri' };
    labelCell.alignment = { horizontal: 'center', vertical: 'middle' };
    valueCell.alignment = { horizontal: 'center', vertical: 'middle' };
    labelCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: KPI_FILL } };
    valueCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: KPI_FILL } };
    labelCell.border = THIN;
    valueCell.border = THIN;
    kpiLabelRow.getCell(end).border = THIN;
    kpiValueRow.getCell(end).border = THIN;
    kpiLabelRow.getCell(end).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: KPI_FILL } };
    kpiValueRow.getCell(end).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: KPI_FILL } };
    if (i >= 3 && typeof kpiValues[i] === 'number') valueCell.numFmt = MONEY_FMT;
  });
  kpiLabelRow.height = 18;
  kpiValueRow.height = 24;
  ws.addRow([]);

  const typeTitle = ws.addRow([pt ? 'Totais por tipo de desconto' : 'Totals by deduction type']);
  ws.mergeCells(typeTitle.number, 1, typeTitle.number, 6);
  typeTitle.getCell(1).font = { bold: true, size: 11, color: { argb: NAVY }, name: 'Calibri' };
  typeTitle.height = 20;

  const typeHeader = ws.addRow(
    pt
      ? ['Tipo', 'Registos', 'Em curso', 'Valor total (Kz)', 'Já descontado (Kz)', 'Por descontar (Kz)']
      : ['Type', 'Records', 'Open', 'Total (Kz)', 'Deducted (Kz)', 'Remaining (Kz)']
  );
  styleHeaderRow(typeHeader, 6);

  const typeMap = new Map<string, { count: number; open: number; total: number; paid: number; remaining: number }>();
  for (const row of rows) {
    const current = typeMap.get(row.typeLabel) || { count: 0, open: 0, total: 0, paid: 0, remaining: 0 };
    current.count += 1;
    if (!row.isFullyPaid) current.open += 1;
    current.total += row.totalAmount;
    current.paid += row.paidAmount;
    current.remaining += row.remainingAmount;
    typeMap.set(row.typeLabel, current);
  }

  Array.from(typeMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0], 'pt'))
    .forEach(([type, stats], index) => {
      const row = ws.addRow([type, stats.count, stats.open, stats.total, stats.paid, stats.remaining]);
      for (let col = 1; col <= 6; col++) {
        styleDataCell(row.getCell(col), {
          align: col === 1 ? 'left' : col >= 4 ? 'right' : 'center',
          money: col >= 4,
        });
      }
      paintAlt(row, 6, index);
      if (stats.remaining > 0) {
        row.getCell(6).font = { size: 9, name: 'Calibri', bold: true, color: { argb: REMAINING_RED } };
      }
    });

  const typeTotal = ws.addRow([
    pt ? 'TOTAL' : 'TOTAL',
    totals.records,
    totals.open,
    totals.total,
    totals.paid,
    totals.remaining,
  ]);
  styleTotalRow(typeTotal, 6, [4, 5, 6]);
  ws.addRow([]);

  const empTitle = ws.addRow([pt ? 'Conferência por funcionário' : 'Check by employee']);
  ws.mergeCells(empTitle.number, 1, empTitle.number, colCount);
  empTitle.getCell(1).font = { bold: true, size: 11, color: { argb: NAVY }, name: 'Calibri' };

  const empHeader = ws.addRow(
    pt
      ? [
          'Nº',
          'Funcionário',
          'BI',
          'Departamento',
          'Filial',
          'Estado',
          'Registos',
          'Em curso',
          'Pagos',
          'Valor total (Kz)',
          'Já descontado (Kz)',
          'Por descontar (Kz)',
          'Prestação em curso (Kz)',
        ]
      : [
          'No.',
          'Employee',
          'ID',
          'Department',
          'Branch',
          'Status',
          'Records',
          'Open',
          'Paid',
          'Total (Kz)',
          'Deducted (Kz)',
          'Remaining (Kz)',
          'Open installment (Kz)',
        ]
  );
  styleHeaderRow(empHeader, colCount);
  const headerRowNum = empHeader.number;

  summaries.forEach((s, index) => {
    const row = ws.addRow([
      s.employeeNumber,
      s.employeeName,
      s.bi,
      s.department,
      s.branchName,
      s.employeeStatus,
      s.deductionCount,
      s.openCount,
      s.paidCount,
      s.totalAmount,
      s.paidAmount,
      s.remainingAmount,
      s.monthlyOpen,
    ]);
    for (let col = 1; col <= colCount; col++) {
      styleDataCell(row.getCell(col), {
        align: col >= 7 ? (col >= 10 ? 'right' : 'center') : col === 1 || col === 6 ? 'center' : 'left',
        money: col >= 10,
      });
    }
    paintAlt(row, colCount, index);
    if (s.remainingAmount > 0) {
      row.getCell(12).font = { size: 9, name: 'Calibri', bold: true, color: { argb: REMAINING_RED } };
    } else {
      row.getCell(12).font = { size: 9, name: 'Calibri', color: { argb: PAID_GREEN } };
    }
  });

  const empTotal = ws.addRow([
    '',
    pt ? 'TOTAL GERAL' : 'GRAND TOTAL',
    '',
    '',
    '',
    '',
    totals.records,
    totals.open,
    summaries.reduce((n, s) => n + s.paidCount, 0),
    totals.total,
    totals.paid,
    totals.remaining,
    summaries.reduce((n, s) => n + s.monthlyOpen, 0),
  ]);
  styleTotalRow(empTotal, colCount, [10, 11, 12, 13]);

  const lastSummaryRow = headerRowNum + summaries.length;
  ws.views = [{ state: 'frozen', ySplit: headerRowNum }];
  ws.autoFilter = { from: { row: headerRowNum, column: 1 }, to: { row: lastSummaryRow, column: colCount } };
  ws.pageSetup.printTitlesRow = `${headerRowNum}:${headerRowNum}`;
}

function addByEmployeeSheet(
  wb: ExcelJS.Workbook,
  input: DeductionsRegisterExportInput,
  rows: DetailRow[],
  summaries: EmployeeSummary[]
): void {
  const pt = isPt(input.language);
  const colCount = 12;
  const ws = wb.addWorksheet(pt ? 'Por funcionário' : 'By employee');
  applyPrintSetup(ws, pt ? 'Descontos por funcionário' : 'Deductions by employee');

  ws.columns = [
    { width: 12 },
    { width: 20 },
    { width: 32 },
    { width: 14 },
    { width: 14 },
    { width: 14 },
    { width: 13 },
    { width: 11 },
    { width: 16 },
    { width: 14 },
    { width: 16 },
    { width: 16 },
  ];

  fillHeaderBand(
    ws,
    colCount,
    input,
    pt ? 'RELATÓRIO DE DESCONTOS — FICHA POR FUNCIONÁRIO' : 'DEDUCTIONS REPORT — EMPLOYEE STATEMENT'
  );

  const detailHeaders = pt
    ? [
        'Data',
        'Tipo',
        'Descrição',
        'Total (Kz)',
        'Já descontado (Kz)',
        'Por descontar (Kz)',
        'Prestação (Kz)',
        'Prestações',
        'Período',
        'Modo',
        'Registado por',
        'Estado',
      ]
    : [
        'Date',
        'Type',
        'Description',
        'Total (Kz)',
        'Deducted (Kz)',
        'Remaining (Kz)',
        'Installment (Kz)',
        'Installments',
        'Period',
        'Mode',
        'Registered by',
        'Status',
      ];

  const rowsByEmployee = new Map<string, DetailRow[]>();
  for (const row of rows) {
    const list = rowsByEmployee.get(row.employeeId) || [];
    list.push(row);
    rowsByEmployee.set(row.employeeId, list);
  }

  summaries.forEach((summary, empIndex) => {
    if (empIndex > 0) {
      const breakRow = ws.addRow([]);
      breakRow.addPageBreak();
    }

    const group = ws.addRow([
      `${pt ? 'Nº' : 'No.'} ${summary.employeeNumber}    ${summary.employeeName}    •    ${summary.branchName}    •    BI ${summary.bi}    •    ${summary.employeeStatus}    •    ${pt ? 'Por descontar' : 'Remaining'}: ${summary.remainingAmount.toLocaleString('pt-AO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Kz`,
    ]);
    ws.mergeCells(group.number, 1, group.number, colCount);
    group.height = 22;
    group.getCell(1).font = { bold: true, size: 10, color: { argb: WHITE }, name: 'Calibri' };
    group.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GROUP_FILL } };
    group.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

    const header = ws.addRow(detailHeaders);
    styleHeaderRow(header, colCount);

    const empRows = rowsByEmployee.get(summary.employeeId) || [];
    empRows.forEach((item, index) => {
      const row = ws.addRow([
        item.date,
        item.typeLabel,
        item.description,
        item.totalAmount,
        item.paidAmount,
        item.remainingAmount,
        item.monthlyAmount,
        `${item.installmentsPaid}/${item.installments}`,
        item.periodLabel,
        item.schedulingLabel,
        item.registeredBy,
        item.statusLabel,
      ]);
      for (let col = 1; col <= colCount; col++) {
        styleDataCell(row.getCell(col), {
          align: col >= 4 && col <= 7 ? 'right' : col === 1 || col === 8 || col === 12 ? 'center' : 'left',
          money: col >= 4 && col <= 7,
          date: col === 1,
          wrap: col === 3,
        });
      }
      paintAlt(row, colCount, index);
      if (item.remainingAmount > 0) {
        row.getCell(6).font = { size: 9, name: 'Calibri', bold: true, color: { argb: REMAINING_RED } };
      }
    });

    const sub = ws.addRow([
      pt ? 'Subtotal' : 'Subtotal',
      `${summary.deductionCount} ${pt ? 'registos' : 'records'}`,
      '',
      summary.totalAmount,
      summary.paidAmount,
      summary.remainingAmount,
      summary.monthlyOpen,
      '',
      '',
      '',
      '',
      '',
    ]);
    sub.height = 20;
    for (let col = 1; col <= colCount; col++) {
      const cell = sub.getCell(col);
      cell.font = { bold: true, size: 9, name: 'Calibri' };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SUBTOTAL_FILL } };
      cell.border = THIN;
      cell.alignment = { vertical: 'middle', horizontal: col >= 4 && col <= 7 ? 'right' : 'left' };
      if (col >= 4 && col <= 7 && typeof cell.value === 'number') cell.numFmt = MONEY_FMT;
    }
  });

  ws.addRow([]);
  const grand = summaries.reduce(
    (acc, s) => ({
      total: acc.total + s.totalAmount,
      paid: acc.paid + s.paidAmount,
      remaining: acc.remaining + s.remainingAmount,
      monthly: acc.monthly + s.monthlyOpen,
    }),
    { total: 0, paid: 0, remaining: 0, monthly: 0 }
  );
  const grandRow = ws.addRow([
    pt ? 'TOTAL GERAL' : 'GRAND TOTAL',
    `${summaries.length} ${pt ? 'funcionários' : 'employees'}`,
    '',
    grand.total,
    grand.paid,
    grand.remaining,
    grand.monthly,
    '',
    '',
    '',
    '',
    '',
  ]);
  styleTotalRow(grandRow, colCount, [4, 5, 6, 7]);
}

function addFullListSheet(
  wb: ExcelJS.Workbook,
  input: DeductionsRegisterExportInput,
  rows: DetailRow[]
): void {
  const pt = isPt(input.language);
  const colCount = 19;
  const ws = wb.addWorksheet(pt ? 'Registos' : 'Registers');
  applyPrintSetup(ws, pt ? 'Descontos por registo' : 'Deductions by register');

  ws.columns = [
    { width: 10 },
    { width: 12 },
    { width: 26 },
    { width: 15 },
    { width: 14 },
    { width: 14 },
    { width: 12 },
    { width: 12 },
    { width: 18 },
    { width: 28 },
    { width: 13 },
    { width: 13 },
    { width: 13 },
    { width: 12 },
    { width: 11 },
    { width: 16 },
    { width: 13 },
    { width: 16 },
    { width: 16 },
  ];

  fillHeaderBand(
    ws,
    colCount,
    input,
    pt ? 'RELATÓRIO DE DESCONTOS — UM REGISTO POR LINHA' : 'DEDUCTIONS REPORT — ONE REGISTER PER LINE'
  );

  const header = ws.addRow(
    pt
      ? [
          'Nº registo',
          'Nº func.',
          'Funcionário',
          'BI',
          'Departamento',
          'Filial',
          'Estado func.',
          'Data',
          'Tipo',
          'Descrição',
          'Total (Kz)',
          'Já descontado (Kz)',
          'Por descontar (Kz)',
          'Prestação (Kz)',
          'Prestações',
          'Período',
          'Modo',
          'Registado por',
          'Estado',
        ]
      : [
          'Register no.',
          'Emp. no.',
          'Employee',
          'ID',
          'Department',
          'Branch',
          'Emp. status',
          'Date',
          'Type',
          'Description',
          'Total (Kz)',
          'Deducted (Kz)',
          'Remaining (Kz)',
          'Installment (Kz)',
          'Installments',
          'Period',
          'Mode',
          'Registered by',
          'Status',
        ]
  );
  styleHeaderRow(header, colCount);
  const headerRowNum = header.number;

  rows.forEach((item, index) => {
    const row = ws.addRow([
      index + 1,
      item.employeeNumber,
      item.employeeName,
      item.bi,
      item.department,
      item.branchName,
      item.employeeStatus,
      item.date,
      item.typeLabel,
      item.description,
      item.totalAmount,
      item.paidAmount,
      item.remainingAmount,
      item.monthlyAmount,
      `${item.installmentsPaid}/${item.installments}`,
      item.periodLabel,
      item.schedulingLabel,
      item.registeredBy,
      item.statusLabel,
    ]);
    for (let col = 1; col <= colCount; col++) {
      styleDataCell(row.getCell(col), {
        align:
          col >= 11 && col <= 14
            ? 'right'
            : col === 1 || col === 2 || col === 7 || col === 8 || col === 15 || col === 19
              ? 'center'
              : 'left',
        money: col >= 11 && col <= 14,
        date: col === 8,
        wrap: col === 10,
      });
    }
    paintAlt(row, colCount, index);
    if (item.remainingAmount > 0) {
      row.getCell(13).font = { size: 9, name: 'Calibri', bold: true, color: { argb: REMAINING_RED } };
    }
  });

  const totals = rows.reduce(
    (acc, r) => ({
      total: acc.total + r.totalAmount,
      paid: acc.paid + r.paidAmount,
      remaining: acc.remaining + r.remainingAmount,
    }),
    { total: 0, paid: 0, remaining: 0 }
  );
  const totalRow = ws.addRow([
    '',
    '',
    pt ? 'TOTAL GERAL' : 'GRAND TOTAL',
    '',
    '',
    '',
    '',
    '',
    '',
    `${rows.length} ${pt ? 'registos' : 'records'}`,
    totals.total,
    totals.paid,
    totals.remaining,
    '',
    '',
    '',
    '',
    '',
    '',
  ]);
  styleTotalRow(totalRow, colCount, [11, 12, 13]);

  const lastListRow = headerRowNum + rows.length;
  ws.views = [{ state: 'frozen', ySplit: headerRowNum }];
  ws.autoFilter = { from: { row: headerRowNum, column: 1 }, to: { row: lastListRow, column: colCount } };
  ws.pageSetup.printTitlesRow = `${headerRowNum}:${headerRowNum}`;
}

async function downloadWorkbook(wb: ExcelJS.Workbook, filename: string): Promise<void> {
  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export async function exportDeductionsRegisterToXlsx(input: DeductionsRegisterExportInput): Promise<void> {
  const pt = isPt(input.language);
  const rows = buildDetailRows(input);

  const wb = new ExcelJS.Workbook();
  wb.creator = input.companyName || 'PayrollAO';
  wb.created = new Date();
  wb.title = pt ? 'Relatório de Descontos' : 'Deductions Report';

  addFullListSheet(wb, input, rows);

  const today = new Date().toISOString().slice(0, 10);
  const employeePart = input.selectedEmployeeName
    ? `-${sanitizeFilePart(input.selectedEmployeeName)}`
    : '';
  await downloadWorkbook(wb, `descontos${employeePart}-${today}.xlsx`);
}
