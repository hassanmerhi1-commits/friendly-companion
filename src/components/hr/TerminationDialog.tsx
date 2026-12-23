import { useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { useLanguage } from "@/lib/i18n";
import { useAuthStore } from "@/stores/auth-store";
import { useHRStore } from "@/stores/hr-store";
import { useDeductionStore, getDeductionTypeLabel } from "@/stores/deduction-store";
import { useLoanStore } from "@/stores/loan-store";
import { formatAOA } from "@/lib/angola-labor-law";
import {
  buildTerminationSettlement,
  collectTerminationDebts,
} from "@/lib/termination-settlement";
import { printTerminationLetter } from "@/lib/print-termination-letter";
import { AlertTriangle, Printer, CheckCircle, FileText } from "lucide-react";
import { toast } from "sonner";
import type { Employee } from "@/types/employee";
import type { TerminationReason } from "@/types/hr";
import type { DeductionType } from "@/types/deduction";

interface TerminationPackage {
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
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  employee: Employee;
  terminationDate: string;
  terminationReason: TerminationReason;
  unusedLeaveDays: number;
  terminationPackage: TerminationPackage;
  onSuccess: () => void;
}

export function TerminationDialog({
  open,
  onOpenChange,
  employee,
  terminationDate,
  terminationReason,
  unusedLeaveDays,
  terminationPackage,
  onSuccess,
}: Props) {
  const { language } = useLanguage();
  const { currentUser } = useAuthStore();
  const { requestTermination } = useHRStore();
  const { deductions, loadDeductions, isLoaded: deductionsLoaded } = useDeductionStore();
  const { loans, loadLoans, isLoaded: loansLoaded } = useLoanStore();

  const [reasonDetails, setReasonDetails] = useState("");
  const [writtenAgreement, setWrittenAgreement] = useState(false);
  const [agreementNote, setAgreementNote] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [isRequested, setIsRequested] = useState(false);

  const pt = language === "pt";

  const handlePrintLetter = async () => {
    try {
      await printTerminationLetter({
        employee,
        terminationDate,
        terminationReason,
        terminationPackage,
        reasonDetails,
        processedBy: currentUser?.name || "",
        language,
        settlement,
      });
    } catch (error) {
      console.error("Error printing termination letter:", error);
      toast.error(pt ? "Não foi possível imprimir a carta." : "Could not print the letter.");
    }
  };

  useEffect(() => {
    if (!open) return;
    if (!deductionsLoaded) void loadDeductions();
    if (!loansLoaded) void loadLoans();
  }, [open, deductionsLoaded, loansLoaded, loadDeductions, loadLoans]);

  useEffect(() => {
    if (!open) {
      setReasonDetails("");
      setWrittenAgreement(false);
      setAgreementNote("");
      setIsProcessing(false);
      setIsRequested(false);
    }
  }, [open]);

  const settlement = useMemo(() => {
    const debts = collectTerminationDebts(employee.id, deductions, loans);
    return buildTerminationSettlement(terminationPackage.totalPackage, debts, writtenAgreement);
  }, [employee.id, deductions, loans, terminationPackage.totalPackage, writtenAgreement]);

  const getReasonLabel = (reason: TerminationReason) => {
    const labels = {
      voluntary: pt ? "Demissão Voluntária" : "Voluntary Resignation",
      dismissal: pt ? "Despedimento" : "Dismissal",
      contract_end: pt ? "Fim de Contrato" : "Contract End",
      retirement: pt ? "Reforma" : "Retirement",
      mutual_agreement: pt ? "Acordo Mútuo" : "Mutual Agreement",
    };
    return labels[reason];
  };

  const debtTypeLabel = (type: string, source: "deduction" | "loan") => {
    if (source === "loan") {
      return type === "advance" ? (pt ? "Adiantamento" : "Advance") : pt ? "Empréstimo" : "Loan";
    }
    return getDeductionTypeLabel(type as DeductionType, language);
  };

  const handleRequestTermination = async () => {
    if (!currentUser) return;
    if (writtenAgreement && !agreementNote.trim()) {
      toast.error(pt ? "Indique a referência do acordo escrito." : "Enter the written agreement reference.");
      return;
    }

    setIsProcessing(true);

    try {
      const result = await requestTermination(employee, {
        employeeId: employee.id,
        terminationDate,
        reason: terminationReason,
        reasonDetails: reasonDetails || undefined,
        yearsOfService: terminationPackage.yearsOfService,
        finalBaseSalary: employee.baseSalary,
        severancePay: terminationPackage.severancePay,
        proportionalLeave: terminationPackage.proportionalLeave,
        proportional13th: terminationPackage.proportional13th,
        proportionalHolidaySubsidy: terminationPackage.proportionalHolidaySubsidy,
        noticePeriodDays: terminationPackage.noticePeriodDays,
        noticeCompensation: terminationPackage.noticeCompensation,
        unusedLeaveDays,
        unusedLeaveCompensation: terminationPackage.unusedLeaveCompensation,
        totalPackage: terminationPackage.totalPackage,
        grossPackage: terminationPackage.totalPackage,
        debtDeducted: settlement.deducted,
        netPackage: settlement.netPackage,
        writtenAgreement,
        agreementNote: writtenAgreement ? agreementNote.trim() : undefined,
        requestedBy: currentUser.name,
        requestedById: currentUser.id,
        requestedAt: new Date().toISOString(),
        processedBy: "",
        processedAt: "",
        letterGenerated: false,
      });

      if (result.success) {
        setIsRequested(true);
        toast.success(
          pt
            ? "Pedido de rescisão enviado. Um utilizador com permissão de aprovação tem de confirmar."
            : "Termination request sent. A user with approval permission must confirm it."
        );
        // Keep the dialog open so the letter can still be printed.
      } else {
        toast.error(result.error || (pt ? "Erro ao pedir rescisão" : "Error requesting termination"));
      }
    } catch (error) {
      console.error("Error requesting termination:", error);
      toast.error(pt ? "Erro ao pedir rescisão" : "Error requesting termination");
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next && isRequested) onSuccess();
      }}
    >
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {isRequested ? (
              <CheckCircle className="h-5 w-5 text-green-500" />
            ) : (
              <AlertTriangle className="h-5 w-5 text-orange-500" />
            )}
            {pt ? "Pedir Rescisão" : "Request Termination"}
          </DialogTitle>
          <DialogDescription>
            {pt
              ? "O colaborador permanece activo até um utilizador com permissão de aprovação confirmar. As dívidas são descontadas só na aprovação."
              : "The employee stays active until a user with approval permission confirms. Debts are deducted only on approval."}
          </DialogDescription>
        </DialogHeader>

        <div className="p-4 bg-muted rounded-lg">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="font-semibold text-lg">{employee.firstName} {employee.lastName}</h3>
              <p className="text-sm text-muted-foreground">{employee.position}</p>
            </div>
            <Badge variant="secondary">{getReasonLabel(terminationReason)}</Badge>
          </div>
          <div className="mt-2 text-sm text-muted-foreground">
            {pt ? "Data de Rescisão:" : "Termination Date:"} {new Date(terminationDate).toLocaleDateString()}
          </div>
        </div>

        <Separator />

        <div className="space-y-2">
          <h4 className="font-medium">{pt ? "Resumo do Pacote" : "Package Summary"}</h4>

          <div className="grid grid-cols-2 gap-2 text-sm">
            <div className="flex justify-between p-2 bg-muted/50 rounded">
              <span>{pt ? "Indemnização" : "Severance"}</span>
              <span className="font-medium">{formatAOA(terminationPackage.severancePay)}</span>
            </div>
            <div className="flex justify-between p-2 bg-muted/50 rounded">
              <span>{pt ? "Férias Proporcionais" : "Proportional Leave"}</span>
              <span className="font-medium">{formatAOA(terminationPackage.proportionalLeave)}</span>
            </div>
            <div className="flex justify-between p-2 bg-muted/50 rounded">
              <span>{pt ? "13º Proporcional" : "Proportional 13th"}</span>
              <span className="font-medium">{formatAOA(terminationPackage.proportional13th)}</span>
            </div>
            <div className="flex justify-between p-2 bg-muted/50 rounded">
              <span>{pt ? "Subsídio de Férias" : "Holiday Subsidy"}</span>
              <span className="font-medium">{formatAOA(terminationPackage.proportionalHolidaySubsidy)}</span>
            </div>
            <div className="flex justify-between p-2 bg-muted/50 rounded">
              <span>{pt ? "Compensação de Aviso" : "Notice Compensation"}</span>
              <span className="font-medium">{formatAOA(terminationPackage.noticeCompensation)}</span>
            </div>
            <div className="flex justify-between p-2 bg-muted/50 rounded">
              <span>{pt ? "Férias Não Gozadas" : "Unused Leave"}</span>
              <span className="font-medium">{formatAOA(terminationPackage.unusedLeaveCompensation)}</span>
            </div>
          </div>

          <div className="p-3 bg-muted/40 rounded-lg mt-3 space-y-1 text-sm">
            <div className="flex justify-between">
              <span>{pt ? "Pacote bruto" : "Gross package"}</span>
              <span className="font-medium">{formatAOA(settlement.grossPackage)}</span>
            </div>
            <div className="flex justify-between">
              <span>
                {pt
                  ? `Tecto legal (${Math.round(settlement.capRate * 100)}%${writtenAgreement ? ", acordo escrito" : ""})`
                  : `Legal cap (${Math.round(settlement.capRate * 100)}%${writtenAgreement ? ", written agreement" : ""})`}
              </span>
              <span className="font-medium">{formatAOA(settlement.capAmount)}</span>
            </div>
            <div className="flex justify-between">
              <span>{pt ? "Dívidas em aberto" : "Open debts"}</span>
              <span className="font-medium">{formatAOA(settlement.totalDebt)}</span>
            </div>
            <div className="flex justify-between">
              <span>{pt ? "A descontar agora" : "To deduct now"}</span>
              <span className="font-medium">{formatAOA(settlement.deducted)}</span>
            </div>
            <div className="flex justify-between">
              <span>{pt ? "Dívida restante" : "Remaining debt"}</span>
              <span className="font-medium">{formatAOA(settlement.remainderDebt)}</span>
            </div>
          </div>

          {settlement.lines.length > 0 && (
            <div className="space-y-1 text-sm">
              <h4 className="font-medium">{pt ? "Dívidas do colaborador" : "Employee debts"}</h4>
              {settlement.lines.map((line) => (
                <div key={`${line.source}-${line.id}`} className="flex justify-between gap-2 p-2 bg-muted/50 rounded">
                  <div>
                    <div className="font-medium">{debtTypeLabel(line.type, line.source)}</div>
                    <div className="text-xs text-muted-foreground">
                      {line.label}
                      {!line.autoDeductible && !writtenAgreement
                        ? pt
                          ? " · precisa de acordo escrito"
                          : " · needs written agreement"
                        : ""}
                    </div>
                  </div>
                  <div className="text-right">
                    <div>{formatAOA(line.remaining)}</div>
                    <div className="text-xs text-muted-foreground">
                      {pt ? "Desconta" : "Deducts"} {formatAOA(line.deducted)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="p-4 bg-primary/10 rounded-lg mt-4">
            <div className="flex justify-between items-center">
              <span className="font-medium text-lg">
                {pt ? "LÍQUIDO A PAGAR" : "NET TO PAY"}
              </span>
              <span className="text-2xl font-bold text-primary">
                {formatAOA(settlement.netPackage)}
              </span>
            </div>
          </div>
        </div>

        <Separator />

        {!isRequested && (
          <div className="space-y-3">
            <div className="flex items-start gap-2">
              <Checkbox
                id="written-agreement"
                checked={writtenAgreement}
                onCheckedChange={(checked) => setWrittenAgreement(checked === true)}
              />
              <Label htmlFor="written-agreement" className="text-sm leading-5">
                {pt
                  ? "Há acordo escrito para descontar acima de 25% e incluir outras dívidas (armazém, faltas, disciplinar, outros)."
                  : "There is a written agreement to deduct above 25% and include other debts (warehouse, absences, disciplinary, other)."}
              </Label>
            </div>
            {writtenAgreement && (
              <div className="space-y-2">
                <Label>{pt ? "Referência do acordo escrito" : "Written agreement reference"}</Label>
                <Textarea
                  value={agreementNote}
                  onChange={(e) => setAgreementNote(e.target.value)}
                  placeholder={pt ? "Ex.: acordo assinado em 12/12/2026" : "E.g. agreement signed on 12/12/2026"}
                  rows={2}
                />
              </div>
            )}
            <div className="space-y-2">
              <Label>{pt ? "Observações (opcional)" : "Notes (optional)"}</Label>
              <Textarea
                value={reasonDetails}
                onChange={(e) => setReasonDetails(e.target.value)}
                placeholder={pt ? "Adicione detalhes sobre a rescisão..." : "Add termination details..."}
                rows={3}
              />
            </div>
          </div>
        )}

        <DialogFooter className="flex-col sm:flex-row gap-2">
          {isRequested ? (
            <>
              <Button variant="outline" onClick={() => void handlePrintLetter()}>
                <Printer className="h-4 w-4 mr-2" />
                {pt ? "Imprimir Carta" : "Print Letter"}
              </Button>
              <Button onClick={() => { onOpenChange(false); onSuccess(); }}>
                {pt ? "Fechar" : "Close"}
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isProcessing}>
                {pt ? "Cancelar" : "Cancel"}
              </Button>
              <Button variant="outline" onClick={() => void handlePrintLetter()}>
                <FileText className="h-4 w-4 mr-2" />
                {pt ? "Pré-visualizar Carta" : "Preview Letter"}
              </Button>
              <Button
                onClick={handleRequestTermination}
                disabled={isProcessing}
                variant="destructive"
              >
                {isProcessing
                  ? pt ? "A enviar..." : "Sending..."
                  : pt ? "Enviar pedido" : "Send request"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
