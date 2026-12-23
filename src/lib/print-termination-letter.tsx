import { renderToStaticMarkup } from "react-dom/server";
import { printHtml } from "@/lib/print";
import { PrintableTerminationLetter } from "@/components/hr/PrintableTerminationLetter";
import type { Employee } from "@/types/employee";
import type { TerminationReason } from "@/types/hr";
import type { TerminationSettlement } from "@/lib/termination-settlement";

type TerminationLetterPackage = {
  yearsOfService: number;
  severancePay: number;
  proportionalLeave: number;
  proportional13th: number;
  proportionalHolidaySubsidy: number;
  noticePeriodDays: number;
  noticeCompensation: number;
  unusedLeaveCompensation: number;
  totalPackage: number;
};

export async function printTerminationLetter(props: {
  employee: Employee;
  terminationDate: string;
  terminationReason: TerminationReason;
  terminationPackage: TerminationLetterPackage;
  reasonDetails?: string;
  processedBy: string;
  language: string;
  settlement?: TerminationSettlement;
}) {
  const markup = renderToStaticMarkup(<PrintableTerminationLetter {...props} />);
  const styles = Array.from(document.querySelectorAll('link[rel="stylesheet"], style'))
    .map((node) => node.outerHTML)
    .join("\n");

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <title>Carta de Rescisao</title>
  ${styles}
  <style>
    @page { size: A4; margin: 12mm; }
    html, body { background: #fff; margin: 0; padding: 0; }
  </style>
</head>
<body>${markup}</body>
</html>`;

  await printHtml(html, { width: 900, height: 1100 });
}
