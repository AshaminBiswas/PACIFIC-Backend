import ExcelJS from 'exceljs';
import { Response } from 'express';

// ─── Theme Colors ────────────────────────────────────────────────────────────
const NAVY_HEADER = 'FF0F172A';
const NAVY_DARK = 'FF1E293B';
const EMERALD_BG = 'FFECFDF5';
const EMERALD_TEXT = 'FF047857';
const ROSE_TEXT = 'FFDC2626';
const ROW_ALT = 'FFF8FAFC';
const BORDER_LIGHT = 'FFE2E8F0';

export const RUPEE_FORMAT = '[$₹-en-IN]#,##0.00;([$₹-en-IN]#,##0.00);"-"';

/** Convert integer paise to rupees */
export const paiseToRupees = (paise: number = 0): number => {
  return Number((paise / 100).toFixed(2));
};

function formatDateDisplay(dateInput: Date | string | null | undefined): string {
  if (!dateInput) return '-';
  const iso = dateInput instanceof Date ? dateInput.toISOString().split('T')[0] : String(dateInput).split('T')[0];
  const parts = iso.split('-');
  if (parts.length !== 3) return iso;
  return `${parts[2]}-${parts[1]}-${parts[0]}`;
}

function getDateIso(dateInput: Date | string | null | undefined): string {
  if (!dateInput) return '';
  return dateInput instanceof Date ? dateInput.toISOString().split('T')[0] : String(dateInput).split('T')[0];
}

function styleHeaderRow(row: ExcelJS.Row, bgArgb: string = NAVY_HEADER) {
  row.height = 28;
  row.eachCell({ includeEmpty: false }, (cell) => {
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: bgArgb },
    };
    cell.font = {
      bold: true,
      color: { argb: 'FFFFFFFF' },
      size: 10,
      name: 'Segoe UI',
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = {
      bottom: { style: 'medium', color: { argb: 'FFCBD5E1' } },
    };
  });
}

function styleDataRow(row: ExcelJS.Row, isEven: boolean) {
  row.height = 22;
  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = { size: 9.5, name: 'Segoe UI', color: { argb: 'FF0F172A' } };
    cell.alignment = { vertical: 'middle' };
    cell.border = {
      top: { style: 'thin', color: { argb: BORDER_LIGHT } },
      bottom: { style: 'thin', color: { argb: BORDER_LIGHT } },
      left: { style: 'thin', color: { argb: BORDER_LIGHT } },
      right: { style: 'thin', color: { argb: BORDER_LIGHT } },
    };
    if (isEven) {
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: ROW_ALT },
      };
    }
  });
}

function styleSummaryRow(row: ExcelJS.Row, bgArgb: string = 'FFF1F5F9') {
  row.height = 24;
  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: bgArgb },
    };
    cell.font = {
      bold: true,
      size: 10,
      name: 'Segoe UI',
      color: { argb: 'FF0F172A' },
    };
    cell.alignment = { vertical: 'middle' };
    cell.border = {
      top: { style: 'medium', color: { argb: 'FF94A3B8' } },
      bottom: { style: 'double', color: { argb: 'FF475569' } },
      left: { style: 'thin', color: { argb: BORDER_LIGHT } },
      right: { style: 'thin', color: { argb: BORDER_LIGHT } },
    };
  });
}

export interface ExpenseLedgerWorkbookInput {
  branchName: string;
  isAllBranches: boolean;
  periodLabel: string;
  periodStartStr: string;
  openingBalancePaise: number;
  topUps: any[];
  entries: any[];
  liveBalance: {
    totalFloatInflowsPaise: number;
    totalFloatCount: number;
    totalExpenseLedgerPaise: number;
    totalExpenseCount: number;
    currentBalancePaise: number;
  };
}

/** Build a single-sheet chronological Cash Ledger workbook with live balance summary at the bottom. */
export async function buildExpenseLedgerWorkbook(
  data: ExpenseLedgerWorkbookInput
): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Pacific Daily Branch Cash Expense Tracker';
  wb.created = new Date();

  const ws = wb.addWorksheet('Cash Ledger', {
    views: [{ showGridLines: true, state: 'frozen', ySplit: 4 }],
  });

  ws.columns = [
    { key: 'slNo', width: 9 },
    { key: 'floatDate', width: 16 },
    { key: 'floatAmount', width: 22 },
    { key: 'expenseDate', width: 16 },
    { key: 'description', width: 46 },
    { key: 'amount', width: 19 },
    { key: 'paidTo', width: 26 },
    { key: 'balance', width: 22 },
  ];

  // Row 1: Title Banner
  ws.mergeCells('A1:H1');
  const titleCell = ws.getCell('A1');
  titleCell.value = 'PACIFIC RESTROOM CUBICLE — DAILY BRANCH EXPENSE CASH LEDGER';
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY_HEADER } };
  titleCell.font = { bold: true, size: 12, color: { argb: 'FFFFFFFF' }, name: 'Segoe UI' };
  titleCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(1).height = 30;

  // Row 2: Metadata Banner
  ws.mergeCells('A2:H2');
  const metaCell = ws.getCell('A2');
  const generatedOn = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  metaCell.value = `Branch: ${data.branchName}   |   Period: ${data.periodLabel}   |   Generated: ${generatedOn} IST`;
  metaCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
  metaCell.font = { bold: true, size: 9.5, color: { argb: 'FF1E293B' }, name: 'Segoe UI' };
  metaCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(2).height = 22;

  // Row 3: Spacer
  ws.getRow(3).height = 8;

  // Row 4: Table Headers
  const headerRow = ws.addRow([
    'Sl No',
    'Cash Float Date',
    'Cash Float Amount (₹)',
    'Expense Date',
    'Description',
    'Amount (₹)',
    'Paid To',
    'Balance (₹)',
  ]);
  styleHeaderRow(headerRow, NAVY_DARK);

  // Merge top-ups and expenses into a unified chronological ledger timeline
  type TimelineItem =
    | { kind: 'FLOAT'; dateIso: string; sortTs: number; record: any }
    | { kind: 'EXPENSE'; dateIso: string; sortTs: number; record: any };

  const timeline: TimelineItem[] = [
    ...data.topUps.map((t) => ({
      kind: 'FLOAT' as const,
      dateIso: getDateIso(t.date),
      sortTs: t.createdAt ? new Date(t.createdAt).getTime() : 0,
      record: t,
    })),
    ...data.entries.map((e) => ({
      kind: 'EXPENSE' as const,
      dateIso: getDateIso(e.date),
      sortTs: e.createdAt ? new Date(e.createdAt).getTime() : 0,
      record: e,
    })),
  ].sort((a, b) => {
    if (a.dateIso !== b.dateIso) return a.dateIso.localeCompare(b.dateIso);
    // Show Cash Float inflows before Expenses on the same calendar day
    if (a.kind !== b.kind) return a.kind === 'FLOAT' ? -1 : 1;
    return a.sortTs - b.sortTs;
  });

  // Row 5: Opening Balance Brought Forward
  let runningPaise = data.openingBalancePaise;
  const openingRupees = paiseToRupees(runningPaise);
  const openingRow = ws.addRow([
    '-',
    '-',
    null,
    '-',
    `Opening Balance Brought Forward (Prior to ${formatDateDisplay(data.periodStartStr)})`,
    null,
    '-',
    openingRupees,
  ]);
  styleSummaryRow(openingRow, 'FFF8FAFC');
  openingRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
  openingRow.getCell(2).alignment = { horizontal: 'center', vertical: 'middle' };
  openingRow.getCell(4).alignment = { horizontal: 'center', vertical: 'middle' };
  openingRow.getCell(8).numFmt = RUPEE_FORMAT;
  openingRow.getCell(8).alignment = { horizontal: 'right', vertical: 'middle' };

  const firstTxRow = 6;
  let lastDataRow = 5;

  if (timeline.length === 0) {
    const emptyRow = ws.addRow([
      '-',
      '-',
      null,
      '-',
      'No cash float top-ups or expense entries recorded in this period.',
      null,
      '-',
      { formula: 'H5+C6-F6', result: openingRupees },
    ]);
    styleDataRow(emptyRow, false);
    emptyRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
    emptyRow.getCell(2).alignment = { horizontal: 'center', vertical: 'middle' };
    emptyRow.getCell(4).alignment = { horizontal: 'center', vertical: 'middle' };
    emptyRow.getCell(5).font = { italic: true, size: 9.5, color: { argb: 'FF64748B' }, name: 'Segoe UI' };
    emptyRow.getCell(8).numFmt = RUPEE_FORMAT;
    emptyRow.getCell(8).alignment = { horizontal: 'right', vertical: 'middle' };
    lastDataRow = 6;
  } else {
    timeline.forEach((item, idx) => {
      const rowNum = firstTxRow + idx;
      const slNo = idx + 1;

      if (item.kind === 'FLOAT') {
        const t = item.record;
        const amtPaise = Number(t.amount || 0);
        runningPaise += amtPaise;
        const runningRupees = paiseToRupees(runningPaise);
        const branchTag = data.isAllBranches && t.branch?.name ? ` [${t.branch.name}]` : '';
        const descParts = [
          `Cash Float: ${t.source || 'Float Top-Up'}`,
          t.referenceNo ? `Ref: ${t.referenceNo}` : '',
          t.notes || '',
        ].filter(Boolean);

        const row = ws.addRow([
          slNo,
          formatDateDisplay(item.dateIso),
          paiseToRupees(amtPaise),
          '-',
          `${descParts.join(' · ')}${branchTag}`,
          null,
          t.branch?.name || data.branchName,
          { formula: `H${rowNum - 1}+C${rowNum}-F${rowNum}`, result: runningRupees },
        ]);
        styleDataRow(row, idx % 2 === 1);
        row.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
        row.getCell(2).alignment = { horizontal: 'center', vertical: 'middle' };
        row.getCell(3).numFmt = RUPEE_FORMAT;
        row.getCell(3).alignment = { horizontal: 'right', vertical: 'middle' };
        row.getCell(3).font = { bold: true, size: 9.5, color: { argb: EMERALD_TEXT }, name: 'Segoe UI' };
        row.getCell(4).alignment = { horizontal: 'center', vertical: 'middle' };
        row.getCell(5).alignment = { wrapText: true, vertical: 'middle' };
        row.getCell(8).numFmt = RUPEE_FORMAT;
        row.getCell(8).alignment = { horizontal: 'right', vertical: 'middle' };
        row.getCell(8).font = {
          bold: true,
          size: 9.5,
          color: { argb: runningPaise < 0 ? ROSE_TEXT : 'FF0F172A' },
          name: 'Segoe UI',
        };
      } else {
        const e = item.record;
        const amtPaise = Number(e.amount || 0);
        runningPaise -= amtPaise;
        const runningRupees = paiseToRupees(runningPaise);
        const branchTag = data.isAllBranches && e.branch?.name ? ` [${e.branch.name}]` : '';
        const statusTag = e.status && e.status !== 'APPROVED' ? ` (${e.status})` : '';
        const categoryLabel = e.category?.name ? `${e.category.name}${e.subCategory ? ` / ${e.subCategory}` : ''} — ` : '';
        const voucherTag = e.entryNumber ? ` [${e.entryNumber}]` : '';
        const desc = `${categoryLabel}${e.description || '-'}${voucherTag}${branchTag}${statusTag}`;

        const row = ws.addRow([
          slNo,
          '-',
          null,
          formatDateDisplay(item.dateIso),
          desc,
          paiseToRupees(amtPaise),
          e.paidTo || '-',
          { formula: `H${rowNum - 1}+C${rowNum}-F${rowNum}`, result: runningRupees },
        ]);
        styleDataRow(row, idx % 2 === 1);
        row.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
        row.getCell(2).alignment = { horizontal: 'center', vertical: 'middle' };
        row.getCell(4).alignment = { horizontal: 'center', vertical: 'middle' };
        row.getCell(5).alignment = { wrapText: true, vertical: 'middle' };
        row.getCell(6).numFmt = RUPEE_FORMAT;
        row.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
        row.getCell(6).font = { bold: true, size: 9.5, color: { argb: ROSE_TEXT }, name: 'Segoe UI' };
        row.getCell(8).numFmt = RUPEE_FORMAT;
        row.getCell(8).alignment = { horizontal: 'right', vertical: 'middle' };
        row.getCell(8).font = {
          bold: true,
          size: 9.5,
          color: { argb: runningPaise < 0 ? ROSE_TEXT : 'FF0F172A' },
          name: 'Segoe UI',
        };
      }

      lastDataRow = rowNum;
    });
  }

  // Period Totals Row
  const periodFloatRupees = paiseToRupees(data.topUps.reduce((s, t) => s + Number(t.amount || 0), 0));
  const periodExpenseRupees = paiseToRupees(data.entries.reduce((s, e) => s + Number(e.amount || 0), 0));
  const periodClosingRupees = paiseToRupees(runningPaise);

  const totalsRow = ws.addRow([
    'TOTAL',
    '',
    { formula: `SUM(C6:C${lastDataRow})`, result: periodFloatRupees },
    '',
    `Period Totals (${data.topUps.length} Cash Float, ${data.entries.length} Expense Entries)`,
    { formula: `SUM(F6:F${lastDataRow})`, result: periodExpenseRupees },
    'Period Closing Balance',
    { formula: `H${lastDataRow}`, result: periodClosingRupees },
  ]);
  const totalsRowNum = totalsRow.number;
  styleSummaryRow(totalsRow, 'FFF1F5F9');
  totalsRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
  totalsRow.getCell(3).numFmt = RUPEE_FORMAT;
  totalsRow.getCell(3).alignment = { horizontal: 'right', vertical: 'middle' };
  totalsRow.getCell(3).font = { bold: true, size: 10, color: { argb: EMERALD_TEXT }, name: 'Segoe UI' };
  totalsRow.getCell(6).numFmt = RUPEE_FORMAT;
  totalsRow.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
  totalsRow.getCell(6).font = { bold: true, size: 10, color: { argb: ROSE_TEXT }, name: 'Segoe UI' };
  totalsRow.getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };
  totalsRow.getCell(8).numFmt = RUPEE_FORMAT;
  totalsRow.getCell(8).alignment = { horizontal: 'right', vertical: 'middle' };

  // Spacer before Live Balance Ledger Summary
  ws.addRow([]);

  // ─── Bottom Live Balance Ledger Summary Block ──────────────────────────────
  const liveSectionHeader = ws.addRow([
    'LIVE BALANCE LEDGER SUMMARY',
    '',
    'Cash Float (Cr +)',
    '',
    'Particulars',
    'Expenses (Dr -)',
    '',
    'Ledger Balance (₹)',
  ]);
  const liveHeaderRowNum = liveSectionHeader.number;
  ws.mergeCells(`A${liveHeaderRowNum}:B${liveHeaderRowNum}`);
  styleHeaderRow(liveSectionHeader, NAVY_HEADER);

  const liveFloatRupees = paiseToRupees(data.liveBalance.totalFloatInflowsPaise);
  const liveExpenseRupees = paiseToRupees(data.liveBalance.totalExpenseLedgerPaise);
  const liveCurrentRupees = paiseToRupees(data.liveBalance.currentBalancePaise);

  const periodSummaryRow = ws.addRow([
    'Period',
    '',
    { formula: `C${totalsRowNum}`, result: periodFloatRupees },
    '',
    `Selected Period Closing Balance (Opening ₹${openingRupees.toLocaleString('en-IN')} + Float - Expenses)`,
    { formula: `F${totalsRowNum}`, result: periodExpenseRupees },
    'Period Balance',
    { formula: `H${totalsRowNum}`, result: periodClosingRupees },
  ]);
  styleDataRow(periodSummaryRow, false);
  periodSummaryRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
  periodSummaryRow.getCell(3).numFmt = RUPEE_FORMAT;
  periodSummaryRow.getCell(3).alignment = { horizontal: 'right', vertical: 'middle' };
  periodSummaryRow.getCell(6).numFmt = RUPEE_FORMAT;
  periodSummaryRow.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
  periodSummaryRow.getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };
  periodSummaryRow.getCell(8).numFmt = RUPEE_FORMAT;
  periodSummaryRow.getCell(8).alignment = { horizontal: 'right', vertical: 'middle' };
  periodSummaryRow.getCell(8).font = { bold: true, size: 9.5, name: 'Segoe UI' };

  const allTimeInRow = ws.addRow([
    'Inflow (+)',
    '',
    liveFloatRupees,
    '',
    `Total Cash Float Received — All-Time (${data.liveBalance.totalFloatCount} top-ups)`,
    null,
    'Credit',
    null,
  ]);
  styleDataRow(allTimeInRow, true);
  allTimeInRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
  allTimeInRow.getCell(3).numFmt = RUPEE_FORMAT;
  allTimeInRow.getCell(3).alignment = { horizontal: 'right', vertical: 'middle' };
  allTimeInRow.getCell(3).font = { bold: true, size: 9.5, color: { argb: EMERALD_TEXT }, name: 'Segoe UI' };
  allTimeInRow.getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };

  const allTimeOutRow = ws.addRow([
    'Outflow (-)',
    '',
    null,
    '',
    `Total Branch Expenses — All-Time (${data.liveBalance.totalExpenseCount} vouchers)`,
    liveExpenseRupees,
    'Debit',
    null,
  ]);
  styleDataRow(allTimeOutRow, false);
  allTimeOutRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
  allTimeOutRow.getCell(6).numFmt = RUPEE_FORMAT;
  allTimeOutRow.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
  allTimeOutRow.getCell(6).font = { bold: true, size: 9.5, color: { argb: ROSE_TEXT }, name: 'Segoe UI' };
  allTimeOutRow.getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };

  const liveBalanceRow = ws.addRow([
    'LIVE',
    '',
    { formula: `C${allTimeInRow.number}`, result: liveFloatRupees },
    '',
    `LIVE BALANCE (Cash In Hand = Total Cash Float - Total Expenses) [${data.branchName}]`,
    { formula: `F${allTimeOutRow.number}`, result: liveExpenseRupees },
    'Live Balance',
    { formula: `C${allTimeInRow.number}-F${allTimeOutRow.number}`, result: liveCurrentRupees },
  ]);
  styleSummaryRow(liveBalanceRow, EMERALD_BG);
  liveBalanceRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
  liveBalanceRow.getCell(3).numFmt = RUPEE_FORMAT;
  liveBalanceRow.getCell(3).alignment = { horizontal: 'right', vertical: 'middle' };
  liveBalanceRow.getCell(3).font = { bold: true, size: 10, color: { argb: EMERALD_TEXT }, name: 'Segoe UI' };
  liveBalanceRow.getCell(6).numFmt = RUPEE_FORMAT;
  liveBalanceRow.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
  liveBalanceRow.getCell(6).font = { bold: true, size: 10, color: { argb: ROSE_TEXT }, name: 'Segoe UI' };
  liveBalanceRow.getCell(7).alignment = { horizontal: 'right', vertical: 'middle' };
  liveBalanceRow.getCell(8).numFmt = RUPEE_FORMAT;
  liveBalanceRow.getCell(8).alignment = { horizontal: 'right', vertical: 'middle' };
  liveBalanceRow.getCell(8).font = {
    bold: true,
    size: 11,
    color: { argb: data.liveBalance.currentBalancePaise < 0 ? ROSE_TEXT : EMERALD_TEXT },
    name: 'Segoe UI',
  };

  ws.autoFilter = {
    from: { row: 4, column: 1 },
    to: { row: Math.max(lastDataRow, 4), column: 8 },
  };

  return wb;
}

// ─── Stream Workbook helper ──────────────────────────────────────────────────
export async function streamWorkbookToResponse(wb: ExcelJS.Workbook, filename: string, res: Response) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

  await wb.xlsx.write(res);
  res.end();
}
