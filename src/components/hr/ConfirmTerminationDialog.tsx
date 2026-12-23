import { useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useLanguage } from "@/lib/i18n";
import { useAuthStore } from "@/stores/auth-store";
import { useHRStore } from "@/stores/hr-store";
import { useDeductionStore, getDeductionTypeLabel } from "@/stores/deduction-store";
import { useLoanStore } from "@/stores/loan-store";
import { formatAOA } from "@/lib/angola-labor-law";
import { buildTerminationSettlement, collectTerminationDebts } from "@/lib/termination-settlement";
import { printTerminationLetter } from "@/lib/print-termination-letter";
import { useEmployeeStore } from "@/stores/employee-store";
import { toast } from "sonner";
import { Printer } from "lucide-react";
import type { TerminationRecord } from "@/types/hr";
import type { DeductionType } from "@/types/deduction";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  record: TerminationRecord | null;
  onEdit?: (record: TerminationRecord) => void;
}

export function ConfirmTerminationDialog({ open, onOpenChange, record, onEdit }: Props) {
  const { language } = useLanguage();
  const { currentUser, hasPermission } = useAuthStore();
  const { confirmTermination, rejectTermination } = useHRStore();
  const employees = useEmployeeStore((state) => state.employees);
  const { deductions, loadDeductions, isLoaded: deductionsLoaded } = useDeductionStore();
  const { loans, loadLoans, isLoaded: loansLoaded } = useLoanStore();
  const [busy, setBusy] = useState(false);
  const pt = language === "pt";

  useEffect(() => {
    if (!open) return;
    if (!deductionsLoaded) void loadDeductions();
    if (!loansLoaded) void loadLoans();
  }, [open, deductionsLoaded, loansLoaded, loadDeductions, loadLoans]);

  const settlement = useMemo(() => {
    if (!record) return null;
    const debts = collectTerminationDebts(record.employeeId, deductions, loans);
    return buildTerminationSettlement(record.grossPackage || record.totalPackage, debts, !!record.writtenAgreement);
  }, [record, deductions, loans]);

  if (!record || !settlement) return null;

  const canConfirm = hasPermission("hr.termination_approve");
  const canEdit = hasPermission("hr.edit");
  const canDelete = hasPermission("hr.delete") || hasPermission("hr.edit");

  const debtTypeLabel = (type: string, source: "deduction" | "loan") => {
    if (source === "loan") {
      return type === "advance" ? (pt ? "Adiantamento" : "Advance") : pt ? "Empréstimo" : "Loan";
    }
    return getDeductionTypeLabel(type as DeductionType, language);
  };

  const handleConfirm = async () => {
    if (!currentUser) return;
    setBusy(true);
    try {
      if (!hasPermission("hr.termination_approve")) {
        toast.error(pt ? "Sem permissão para aprovar rescisões." : "No permission to approve terminations.");
        return;
      }
      const result = await confirmTermination(record.id, { id: currentUser.id, name: currentUser.name });
      if (result.success) {
        toast.success(pt ? "Rescisão confirmada." : "Termination confirmed.");
        onOpenChange(false);
      } else {
        toast.error(result.error || (pt ? "Erro ao confirmar" : "Error confirming"));
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePrintLetter = async () => {
    const employee = employees.find((e) => e.id === record.employeeId);
    if (!employee) {
      toast.error(pt ? "Colaborador não encontrado para imprimir a carta." : "Employee not found to print the letter.");
      return;
    }
    try {
      await printTerminationLetter({
        employee,
        terminationDate: record.terminationDate,
        terminationReason: record.reason,
        terminationPackage: {
          yearsOfService: record.yearsOfService,
          severancePay: record.severancePay,
          proportionalLeave: record.proportionalLeave,
          proportional13th: record.proportional13th,
          proportionalHolidaySubsidy: record.proportionalHolidaySubsidy,
          noticePeriodDays: record.noticePeriodDays,
          noticeCompensation: record.noticeCompensation,
          unusedLeaveCompensation: record.unusedLeaveCompensation,
          totalPackage: record.grossPackage || record.totalPackage,
        },
        reasonDetails: record.reasonDetails,
        processedBy: record.confirmedBy || record.requestedBy || currentUser?.name || "",
        language,
        settlement,
      });
    } catch (error) {
      console.error("Error printing termination letter:", error);
      toast.error(pt ? "Não foi possível imprimir a carta." : "Could not print the letter.");
    }
  };

  const handleReject = async () => {
    if (!currentUser) return;
    setBusy(true);
    try {
      const result = await rejectTermination(record.id, currentUser.name);
      if (result.success) {
        toast.success(pt ? "Pedido eliminado. O colaborador continua activo." : "Request deleted. The employee stays active.");
        onOpenChange(false);
      } else {
        toast.error(result.error || (pt ? "Erro ao recusar" : "Error rejecting"));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{pt ? "Confirmar rescisão" : "Confirm termination"}</DialogTitle>
          <DialogDescription>
            {pt
              ? "A confirmação desconta as dívidas permitidas e só então desliga o colaborador."
              : "Confirmation deducts the allowed debts and only then terminates the employee."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          <div className="flex items-center justify-between">
            <div>
              <p className="font-semibold">{record.employeeName}</p>
              <p className="text-muted-foreground">
                {pt ? "Pedido por" : "Requested by"} {record.requestedBy || "—"}
              </p>
            </div>
            <Badge variant="secondary">{pt ? "Pendente" : "Pending"}</Badge>
          </div>

          {!canConfirm && (
            <p className="text-amber-700 bg-amber-50 border border-amber-200 rounded-md p-2">
              {pt
                ? "Precisa da permissão Aprovar rescisão para confirmar este pedido."
                : "You need the Approve termination permission to confirm this request."}
            </p>
          )}

          <div className="space-y-1 p-3 bg-muted/40 rounded-lg">
            <div className="flex justify-between"><span>{pt ? "Pacote bruto" : "Gross package"}</span><span>{formatAOA(settlement.grossPackage)}</span></div>
            <div className="flex justify-between"><span>{pt ? "Tecto de desconto" : "Deduction cap"}</span><span>{formatAOA(settlement.capAmount)}</span></div>
            <div className="flex justify-between"><span>{pt ? "A descontar" : "To deduct"}</span><span>{formatAOA(settlement.deducted)}</span></div>
            <div className="flex justify-between"><span>{pt ? "Dívida restante" : "Remaining debt"}</span><span>{formatAOA(settlement.remainderDebt)}</span></div>
            <div className="flex justify-between font-semibold pt-1 border-t"><span>{pt ? "Líquido a pagar" : "Net to pay"}</span><span>{formatAOA(settlement.netPackage)}</span></div>
          </div>

          {record.writtenAgreement && (
            <p className="text-xs text-muted-foreground">
              {pt ? "Acordo escrito:" : "Written agreement:"} {record.agreementNote || "—"}
            </p>
          )}

          {settlement.lines.map((line) => (
            <div key={`${line.source}-${line.id}`} className="flex justify-between gap-2 p-2 bg-muted/50 rounded">
              <div>
                <div className="font-medium">{debtTypeLabel(line.type, line.source)}</div>
                <div className="text-xs text-muted-foreground">{line.label}</div>
              </div>
              <div className="text-right">
                <div>{formatAOA(line.remaining)}</div>
                <div className="text-xs text-muted-foreground">{pt ? "Desconta" : "Deducts"} {formatAOA(line.deducted)}</div>
              </div>
            </div>
          ))}
        </div>

        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            {pt ? "Fechar" : "Close"}
          </Button>
          <Button variant="outline" onClick={() => void handlePrintLetter()} disabled={busy}>
            <Printer className="h-4 w-4 mr-1" />
            {pt ? "Imprimir carta" : "Print letter"}
          </Button>
          {onEdit && (
            <Button
              variant="outline"
              onClick={() => {
                onEdit(record);
                onOpenChange(false);
              }}
              disabled={busy || !canEdit}
            >
              {pt ? "Editar" : "Edit"}
            </Button>
          )}
          <Button variant="outline" onClick={handleReject} disabled={busy || !canDelete}>
            {pt ? "Eliminar pedido" : "Delete request"}
          </Button>
          <Button variant="destructive" onClick={handleConfirm} disabled={busy || !canConfirm}>
            {busy ? (pt ? "A confirmar..." : "Confirming...") : pt ? "Aprovar rescisão" : "Approve termination"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
