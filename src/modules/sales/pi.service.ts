import { prisma } from '../../config/database';
import { env } from '../../config/env';
import QRCode from 'qrcode';
import { sequenceService } from '../sequences/sequence.service';
import { calculateGstTax, GST_STATE_CODE_MAP, isDelhiGst } from '../tax/tax.engine';
import { qrService } from '../qr/qr.service';
import { pdfService } from '../pdf/pdf.service';
import { numberToWords } from '../utils/numberToWords';
import { auditService } from '../audit/audit.service';
import { ordersService } from '../orders/orders.service';
import { documentRevisionService } from '../docs/documentRevision.service';
import { isHardwareItem, isLockerItem } from '../utils/itemClassification';

async function fetchImageAsDataUri(url: string, timeoutMs = 2500): Promise<string> {
  if (!url || url.startsWith('data:')) return url;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return url;
    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const contentType = res.headers.get('content-type') || 'image/png';
    return `data:${contentType};base64,${buffer.toString('base64')}`;
  } catch {
    return url;
  }
}

export function sanitizePiItem<T extends Record<string, any>>(it: T): T {
  let desc = it.description || '';
  desc = desc
    .replace(/\s*\|\s*Door:\s*N\/A(?:\s*\(Divider\s*Screen\))?/gi, '')
    .replace(/Door:\s*N\/A(?:\s*\(Divider\s*Screen\))?\s*\|\s*/gi, '')
    .replace(/Door:\s*N\/A(?:\s*\(Divider\s*Screen\))?/gi, '')
    .replace(/\s*\|\s*Hardware:\s*Grade\s*304\s*Wall\s*Clamps[^\)|]*/gi, '')
    .replace(/Hardware:\s*Grade\s*304\s*Wall\s*Clamps[^\)|]*\s*\|\s*/gi, '')
    .replace(/Hardware:\s*Grade\s*304\s*Wall\s*Clamps[^\)|]*/gi, '')
    .replace(/\(\s*\|\s*/g, '(')
    .replace(/\s*\|\s*\)/g, ')')
    .replace(/\(\s*\)/g, '')
    .trim();

  const descLower = (desc || '').toLowerCase();
  const isUrinal =
    it.systemCategory === 'ump' ||
    descLower.includes('urinal') ||
    descLower.includes('ump') ||
    descLower.includes('divider screen');

  let doorSize = it.doorSize;
  if (isUrinal || (doorSize && (doorSize.toLowerCase().includes('n/a') || doorSize.toLowerCase().includes('divider screen')))) {
    doorSize = null;
  }

  let hardwarePackage = it.hardwarePackage;
  if (isUrinal || (hardwarePackage && (
    hardwarePackage.toLowerCase().includes('wall clamps') ||
    hardwarePackage.toLowerCase().includes('cantilever')
  ))) {
    hardwarePackage = null;
  }

  return {
    ...it,
    description: desc,
    doorSize,
    hardwarePackage,
  };
}

export const piService = {
  async list(query: {
    page?: number;
    limit?: number;
    status?: string;
    customerId?: string;
    search?: string;
    branch?: string;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
    fromDate?: string;
    toDate?: string;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const andClauses: any[] = [];
    if (query.status) andClauses.push({ status: query.status });
    if (query.customerId) andClauses.push({ customerId: query.customerId });
    if (query.fromDate || query.toDate) {
      const dateClause: any = {};
      if (query.fromDate) dateClause.gte = new Date(query.fromDate);
      if (query.toDate) {
        const toD = new Date(query.toDate);
        toD.setHours(23, 59, 59, 999);
        dateClause.lte = toD;
      }
      andClauses.push({ piDate: dateClause });
    }
    if (query.branch) {
      const b = query.branch.toUpperCase();
      if (b === 'KOLKATA' || b === 'KOL') {
        andClauses.push({
          OR: [
            { piNumber: { startsWith: 'PPSK/' } },
            { piNumber: { contains: 'KOL' } },
            { companyProfileId: 'a25090ef-f6c0-407f-8b1e-1da8d506308c' },
            { companyProfile: { stateCode: '19' } },
            { companyProfile: { entityCode: 'PPS-KOL' } },
            { companyProfile: { companyName: { contains: 'Kolkata' } } },
            { companyProfile: { state: { contains: 'Bengal' } } },
          ],
        });
      } else if (b === 'MAIN' || b === 'DELHI') {
        andClauses.push({
          NOT: [
            { piNumber: { startsWith: 'PPSK/' } },
            { piNumber: { contains: 'KOL' } },
            { companyProfileId: 'a25090ef-f6c0-407f-8b1e-1da8d506308c' },
            { companyProfile: { stateCode: '19' } },
            { companyProfile: { entityCode: 'PPS-KOL' } },
            { companyProfile: { companyName: { contains: 'Kolkata' } } },
            { companyProfile: { state: { contains: 'Bengal' } } },
          ],
        });
      }
    }
    if (query.search) {
      andClauses.push({
        OR: [
          { piNumber: { contains: query.search, mode: 'insensitive' } },
          { customer: { legalName: { contains: query.search, mode: 'insensitive' } } },
          { placeOfSupply: { contains: query.search, mode: 'insensitive' } },
        ],
      });
    }

    const where: any = andClauses.length > 0 ? { AND: andClauses } : {};

    const sortOrder: 'asc' | 'desc' = query.sortOrder === 'asc' ? 'asc' : 'desc';
    const sortBy = query.sortBy || 'piDate';
    let orderBy: any = [{ piDate: sortOrder }, { createdAt: sortOrder }, { id: 'desc' }];
    if (sortBy === 'createdAt') {
      orderBy = [{ createdAt: sortOrder }, { id: 'desc' }];
    } else if (sortBy === 'piNumber') {
      orderBy = [{ piNumber: sortOrder }, { id: 'desc' }];
    } else if (sortBy === 'grandTotal') {
      orderBy = [{ grandTotal: sortOrder }, { id: 'desc' }];
    }

    const [items, total] = await Promise.all([
      prisma.proformaInvoice.findMany({
        where,
        include: {
          customer: true,
          companyProfile: true,
          parties: true,
          items: true,
          taxSummary: true,
          createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
          issuedBy: { select: { id: true, firstName: true, lastName: true, email: true } },
        },
        orderBy,
        skip,
        take: limit,
      }),
      prisma.proformaInvoice.count({ where }),
    ]);

    const sanitizedItems = items.map((p: any) => {
      if (p.items && Array.isArray(p.items)) {
        p.items = p.items.map(sanitizePiItem);
      }
      return p;
    });

    return {
      items: sanitizedItems,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  },

  async getById(id: string) {
    const pi = await prisma.proformaInvoice.findUnique({
      where: { id },
      include: {
        customer: {
          include: { contacts: true, addresses: true },
        },
        companyProfile: {
          include: { addresses: true, bankAccounts: true, signatories: true, terms: true },
        },
        parties: true,
        items: {
          include: { product: true },
          orderBy: { serialNumber: 'asc' },
        },
        taxSummary: {
          orderBy: { gstRate: 'asc' },
        },
        terms: {
          orderBy: { clauseNumber: 'asc' },
        },
        revisions: {
          orderBy: { revisionNumber: 'desc' },
        },
        statusHistory: {
          include: { changedBy: { select: { id: true, firstName: true, lastName: true } } },
          orderBy: { createdAt: 'desc' },
        },
        verificationTokens: true,
        qrCodes: true,
        paymentAllocations: {
          include: { payment: true },
        },
        followups: {
          include: { logs: true },
          orderBy: { createdAt: 'desc' },
        },
        createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
        issuedBy: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    });

    if (!pi) throw Object.assign(new Error('Proforma Invoice not found'), { status: 404 });
    if (pi.items && Array.isArray(pi.items)) {
      (pi as any).items = pi.items.map(sanitizePiItem);
    }

    // Ensure advanceReceivedAmount and advancePaymentStatus reflect actual paymentAllocations
    if (pi.paymentAllocations && pi.paymentAllocations.length > 0) {
      const totalAllocated = pi.paymentAllocations.reduce(
        (sum: number, a: any) => sum + Number(a.allocatedAmount || 0),
        0
      );
      if (totalAllocated > 0 && totalAllocated > Number(pi.advanceReceivedAmount || 0)) {
        (pi as any).advanceReceivedAmount = totalAllocated;
        const totalBill = Number(pi.grandTotal || 0);
        const req = Number(pi.advanceRequiredAmount) || (totalBill * (Number(pi.advancePercentage || 50) / 100));
        (pi as any).advancePaymentStatus = (totalAllocated >= totalBill || (req > 0 && totalAllocated >= req)) ? 'FULLY_RECEIVED' : 'PARTIAL';
        prisma.proformaInvoice.update({
          where: { id: pi.id },
          data: {
            advanceReceivedAmount: totalAllocated,
            advancePaymentStatus: (pi as any).advancePaymentStatus,
          },
        }).catch(() => {});
      }
    }

    return pi;
  },

  async create(data: any, userId?: string) {
    // 1. Resolve Company Profile & State Code outside transaction
    let companyProfileId = data.companyProfileId;
    let company = companyProfileId
      ? await prisma.companyProfile.findUnique({ where: { id: companyProfileId } })
      : await prisma.companyProfile.findFirst({ where: { status: 'ACTIVE' } });

    if (!company) {
      company = await prisma.companyProfile.findFirst();
    }
    if (!company) {
      throw new Error('No active company profile found. Please configure company profile.');
    }
    companyProfileId = company.id;

    // 2. Resolve Customer Party (business_parties)
    let customerId = data.customerId;
    let customerParty: any = null;
    if (customerId) {
      const party = await prisma.businessParty.findUnique({ where: { id: customerId } });
      if (!party) customerId = null;
      else customerParty = party;
    }
    if (!customerId) {
      const partyName = data.billTo?.partyName?.trim() || 'Direct Customer Party';
      const gstin = data.billTo?.gstin ? data.billTo.gstin.toUpperCase().trim() : undefined;
      let matchedParty = gstin ? await prisma.businessParty.findFirst({ where: { gstin } }) : null;
      if (!matchedParty && partyName) {
        matchedParty = await prisma.businessParty.findFirst({
          where: { legalName: { equals: partyName, mode: 'insensitive' } },
        });
      }
      if (!matchedParty) {
        matchedParty = await prisma.businessParty.create({
          data: {
            legalName: partyName,
            tradeName: partyName,
            partyType: 'CUSTOMER',
            gstin: gstin || null,
            pan: gstin && gstin.length >= 12 ? gstin.slice(2, 12) : null,
            phone: data.billTo?.phone || null,
            email: data.billTo?.email || null,
            companyProfileId,
          },
        });
      }
      customerParty = matchedParty;
      customerId = matchedParty.id;
    }

    // 3. Validate candidate product IDs against erp_products
    const rawItems = Array.isArray(data.items) ? data.items : [];
    const candidateProductIds = rawItems
      .map((it: any) => it.productId)
      .filter((pid: any): pid is string => typeof pid === 'string' && pid.trim().length > 0);

    const validProductMap = new Set<string>();
    if (candidateProductIds.length > 0) {
      const dbProducts = await prisma.product.findMany({
        where: { id: { in: candidateProductIds } },
        select: { id: true },
      });
      dbProducts.forEach((p) => validProductMap.add(p.id));
    }

    // 4. Generate official sequential number starting with PPS (e.g. PPS/PI/2026-27/0001)
    let officialPiNumber = data.piNumber;
    if (!officialPiNumber || officialPiNumber.startsWith('DRAFT-')) {
      const seq = await sequenceService.getNextDocumentNumber(companyProfileId, 'PI');
      officialPiNumber = seq.number;
    }

    const createdPi = await prisma.$transaction(async (tx) => {
      const sellerStateCode = (company.stateCode || '07').trim();
      const buyerGstin = (data.billTo?.gstin || customerParty?.gstin || '').trim().toUpperCase();
      const isDelhi = isDelhiGst(buyerGstin, data.placeOfSupplyStateCode, data.placeOfSupply);

      let posStateCode = (data.placeOfSupplyStateCode || '').trim();
      let posName = (data.placeOfSupply || '').trim();

      if (buyerGstin.length >= 2) {
        if (isDelhi) {
          posStateCode = '07';
          posName = posName || 'Delhi';
        } else {
          const prefix = buyerGstin.slice(0, 2);
          posStateCode = posStateCode || prefix;
          posName = posName && posName.toLowerCase() !== 'delhi' ? posName : (GST_STATE_CODE_MAP[prefix] || 'Interstate');
        }
      } else {
        posStateCode = posStateCode || (isDelhi ? '07' : sellerStateCode);
        posName = posName || (isDelhi ? 'Delhi' : (GST_STATE_CODE_MAP[posStateCode] || 'Delhi'));
      }

      // 5. Compute Tax Engine Totals on the server (incorporating pre-GST cash deduction if cash received)
      const cashReceivedInput = data.cashReceived !== undefined
        ? Number(data.cashReceived)
        : data.advancePaymentMode === 'CASH'
          ? Number(data.advanceReceivedAmount)
          : 0;

      const taxResult = calculateGstTax({
        sellerStateCode,
        placeOfSupplyStateCode: posStateCode,
        buyerGstin,
        items: rawItems.map((it: any) => {
          const isLocker = isLockerItem(it, data);
          const tierRows = isLocker ? (parseFloat(String(it.unit).replace(/[^0-9.]/g, '')) || 1) : 1;
          const qty = Number(it.quantity) || 1;
          const rate = Number(it.rate) || 0;
          const calculatedAmount = isLocker ? (tierRows * qty * rate) : (qty * rate);
          const amount = it.amount !== undefined ? Number(it.amount) : calculatedAmount;
          return {
            productId: (it.productId && validProductMap.has(it.productId)) ? it.productId : null,
            description: it.description,
            quantity: qty,
            rate: rate,
            amount: amount,
            gstRate: Number(it.gstRate ?? 18),
          };
        }),
        freightAmount: Number(data.freightAmount) || 0,
        installationCharge: Number(data.installationCharge) || 0,
        installationGstRate: Number(data.installationGstRate ?? 18),
        isReverseCharge: Boolean(data.reverseCharge),
        cashReceived: cashReceivedInput,
      });

      // 6. Amount in words
      const words = numberToWords(taxResult.grandTotal, company.currency || 'INR');

      // 7. Default Terms
      const defaultTerms = [
        'Goods once sold will not be taken back or exchanged.',
        'If the bill is not paid by the due date, interest will be charged at 18% per annum.',
        'The seller is not responsible for any loss or damage to goods in transit.',
        'The buyer undertakes to submit prescribed statutory declarations to seller on demand.',
        'Subject to Delhi jurisdiction only.',
      ];

      const termsList = Array.isArray(data.terms) && data.terms.length > 0 ? data.terms : defaultTerms;

      // 8. Create Proforma Invoice with official PPS number
      const pi = await tx.proformaInvoice.create({
        data: {
          piNumber: officialPiNumber,
          piDate: data.piDate ? new Date(data.piDate) : new Date(),
          companyProfileId,
          customerId,
          placeOfSupply: posName,
          placeOfSupplyStateCode: posStateCode,
          reverseCharge: Boolean(data.reverseCharge),
          modeOfTransport: data.modeOfTransport,
          vehicleNumber: data.vehicleNumber,
          grLrNumber: data.grLrNumber,
          linkedPoNumber: data.linkedPoNumber,
          linkedPoDate: data.linkedPoDate ? new Date(data.linkedPoDate) : undefined,
          subtotal: taxResult.subtotal,
          freightAmount: taxResult.freightAmount,
          freightTerms: data.freightTerms || (Number(data.freightAmount || 0) > 0 ? 'Fixed' : 'Extra as Actual / To pay'),
          freightCustomNote: data.freightCustomNote || null,
          installationCharge: taxResult.installationCharge,
          installationRatePerCubicle: data.installationRatePerCubicle !== undefined && data.installationRatePerCubicle !== null ? Number(data.installationRatePerCubicle) : null,
          installationCubicleCount: data.installationCubicleCount !== undefined && data.installationCubicleCount !== null ? Number(data.installationCubicleCount) : null,
          installationOption: data.installationOption || 'Included',
          installationCustomNote: data.installationCustomNote || null,
          taxableAmount: taxResult.totalTaxableAmount,
          cgstAmount: taxResult.cgstAmount,
          sgstAmount: taxResult.sgstAmount,
          igstAmount: taxResult.igstAmount,
          totalTaxAmount: taxResult.totalTaxAmount,
          roundingAdjustment: taxResult.roundingAdjustment,
          grandTotal: taxResult.grandTotal,
          amountInWords: words,
          currency: company.currency || 'INR',
          status: 'DRAFT',
          advancePercentage: data.advancePercentage !== undefined ? Number(data.advancePercentage) : 50,
          advanceRequiredAmount: data.advanceRequiredAmount !== undefined ? Number(data.advanceRequiredAmount) : Math.round(taxResult.grandTotal * 0.5),
          advanceReceivedAmount: cashReceivedInput > 0 ? cashReceivedInput : (Number(data.advanceReceivedAmount) || 0),
          advancePaymentStatus: data.advancePaymentStatus || (cashReceivedInput > 0 ? 'PARTIAL' : (Number(data.advanceReceivedAmount) >= (data.advanceRequiredAmount || taxResult.grandTotal * 0.5) ? 'FULLY_RECEIVED' : Number(data.advanceReceivedAmount) > 0 ? 'PARTIAL' : 'PENDING')),
          advancePaymentDate: data.advancePaymentDate ? new Date(data.advancePaymentDate) : (cashReceivedInput > 0 ? new Date() : undefined),
          advancePaymentReference: data.advancePaymentReference || (cashReceivedInput > 0 ? 'CASH-SETTLEMENT-DEDUCTION' : null),
          advancePaymentMode: cashReceivedInput > 0 ? 'CASH' : (data.advancePaymentMode || null),
          quotationId: data.quotationId || null,
          quotationRef: data.quotationRef || null,
          createdById: userId,
          items: {
            create: taxResult.items.map((it, idx) => ({
              serialNumber: idx + 1,
              productId: (rawItems[idx]?.productId && validProductMap.has(rawItems[idx]?.productId)) ? rawItems[idx]?.productId : null,
              description: it.description,
              hsnSac: rawItems[idx]?.hsnSac || '9403',
              quantity: it.quantity,
              unit: rawItems[idx]?.unit || 'NOS',
              rate: it.rate,
              amount: it.amount,
              gstRate: it.gstRate,
              taxableAmount: it.taxableAmount,
              cgst: it.cgst,
              sgst: it.sgst,
              igst: it.igst,
              totalAmount: it.totalAmount,
              boardType: typeof rawItems[idx]?.boardType === 'string' && rawItems[idx].boardType.trim() ? rawItems[idx].boardType.trim() : null,
              boardThickness: rawItems[idx]?.boardThickness || null,
              boardColor: rawItems[idx]?.boardColor || null,
              cubicleSize: rawItems[idx]?.cubicleSize || null,
              doorSize: rawItems[idx]?.doorSize || null,
              overallHeight: rawItems[idx]?.overallHeight || null,
              hardwarePackage: rawItems[idx]?.hardwarePackage || null,
            })),
          },
          taxSummary: {
            create: taxResult.taxSummary.map((ts) => ({
              gstRate: ts.gstRate,
              taxableAmount: ts.taxableAmount,
              cgst: ts.cgst,
              sgst: ts.sgst,
              igst: ts.igst,
              totalTax: ts.totalTax,
            })),
          },
          terms: {
            create: termsList.map((t: string, idx: number) => ({
              clauseNumber: idx + 1,
              text: t,
            })),
          },
          parties: {
            create: [
              {
                partyRole: 'BILL_TO',
                partyName: data.billTo?.partyName || 'Customer Billing Party',
                gstin: data.billTo?.gstin ? data.billTo.gstin.toUpperCase().trim() : undefined,
                addressLine: data.billTo?.addressLine || 'Registered Address',
                state: data.billTo?.state || posName,
                stateCode: data.billTo?.stateCode || posStateCode,
                phone: data.billTo?.phone,
                email: data.billTo?.email,
              },
              {
                partyRole: 'SHIP_TO',
                partyName: data.shipTo?.partyName || data.billTo?.partyName || 'Customer Delivery Site',
                gstin: data.shipTo?.gstin ? data.shipTo.gstin.toUpperCase().trim() : undefined,
                addressLine: data.shipTo?.addressLine || data.billTo?.addressLine || 'Delivery Address',
                state: data.shipTo?.state || data.billTo?.state || posName,
                stateCode: data.shipTo?.stateCode || data.billTo?.stateCode || posStateCode,
                phone: data.shipTo?.phone || data.billTo?.phone,
              },
            ],
          },
          statusHistory: {
            create: {
              toStatus: 'DRAFT',
              changedById: userId,
              comment: 'Proforma Invoice draft created',
            },
          },
        },
        include: {
          items: true,
          taxSummary: true,
          parties: true,
          terms: true,
        },
      });

      await auditService.log({
        userId,
        action: 'CREATE',
        module: 'Sales',
        entityType: 'ProformaInvoice',
        entityId: pi.id,
        newData: pi,
      });

      return pi;
    }, {
      maxWait: 15000,
      timeout: 45000,
    });

    // Automatically snapshot Revision 1 (Original Version) and generate archived PDF
    try {
      await documentRevisionService.createPiRevision(createdPi.id, 1, 'Initial issuance (Rev 01)', userId);
    } catch (revErr) {
      console.warn(`[PIService] Warning: Failed to create initial revision for PI ${createdPi.id}:`, revErr);
    }

    return createdPi;
  },

  /**
   * Official PI Issuance: Permanently assigns an atomic sequence number (e.g. PPS/PI/2026-27/0815)
   * and creates a cryptographically signed QR verification token.
   */
  async issue(id: string, userId: string) {
    // Fetch PI first (outside transaction) to get companyProfileId for sequence generation
    const piCheck = await prisma.proformaInvoice.findUnique({
      where: { id },
      include: { companyProfile: true, customer: true, parties: true },
    });
    if (!piCheck) throw Object.assign(new Error('Proforma Invoice not found'), { status: 404 });
    if (piCheck.status === 'ISSUED') {
      throw new Error('Proforma Invoice is already issued and immutable');
    }

    // Generate atomic sequence number OUTSIDE the main transaction to avoid nested $transaction conflict
    const seq = await sequenceService.getNextDocumentNumber(piCheck.companyProfileId, 'PI');
    const officialPiNumber = seq.number;

    const issuedPi = await prisma.$transaction(async (tx) => {
      // Re-fetch PI inside transaction for consistent state
      const pi = await tx.proformaInvoice.findUnique({
        where: { id },
        include: { companyProfile: true, customer: true, parties: true },
      });
      if (!pi) throw Object.assign(new Error('Proforma Invoice not found'), { status: 404 });
      if (pi.status === 'ISSUED') throw new Error('Proforma Invoice is already issued and immutable');

      // Update PI
      const updated = await tx.proformaInvoice.update({
        where: { id },
        data: {
          piNumber: officialPiNumber,
          status: 'ISSUED',
          issuedById: userId,
          statusHistory: {
            create: {
              fromStatus: pi.status,
              toStatus: 'ISSUED',
              changedById: userId,
              comment: `Officially issued with number ${officialPiNumber}`,
            },
          },
        },
        include: {
          companyProfile: true,
          customer: true,
        },
      });

      // Register public QR verification token
      await qrService.registerDocumentQr({
        documentType: 'PI',
        documentId: id,
        documentNumber: officialPiNumber,
        companyName: pi.companyProfile.companyName,
        partyName: pi.customer.legalName,
        date: pi.piDate.toISOString(),
        totalAmount: Number(pi.grandTotal),
        currency: pi.currency,
        status: 'ISSUED',
      });

      // Create initial receivable entry
      const customerProfile = await tx.customerProfile.findUnique({
        where: { partyId: pi.customerId },
      });

      if (customerProfile) {
        await tx.receivableEntry.create({
          data: {
            customerId: customerProfile.id,
            proformaInvoiceId: pi.id,
            totalAmount: pi.grandTotal,
            paidAmount: 0,
            balanceAmount: pi.grandTotal,
            status: 'OPEN',
          },
        });
      }

      await auditService.log({
        userId,
        action: 'ISSUE',
        module: 'Sales',
        entityType: 'ProformaInvoice',
        entityId: id,
        newData: { piNumber: officialPiNumber, status: 'ISSUED' },
      });

      return updated;
    }, {
      maxWait: 15000,
      timeout: 45000,
    });

    // Refresh revision record with official PI sequence number and PDF
    try {
      await documentRevisionService.createPiRevision(
        id,
        issuedPi.revisionNumber || 1,
        `Officially issued with number ${officialPiNumber}`,
        userId
      );
    } catch (revErr) {
      console.warn(`[PIService] Warning: Failed to sync revision for issued PI ${id}:`, revErr);
    }

    return issuedPi;
  },

  async duplicate(id: string, userId: string) {
    const original = await this.getById(id);

    return this.create(
      {
        companyProfileId: original.companyProfileId,
        customerId: original.customerId,
        placeOfSupply: original.placeOfSupply,
        placeOfSupplyStateCode: original.placeOfSupplyStateCode,
        reverseCharge: original.reverseCharge,
        modeOfTransport: original.modeOfTransport,
        vehicleNumber: original.vehicleNumber,
        freightAmount: Number(original.freightAmount),
        freightTerms: (original as any).freightTerms || (Number(original.freightAmount || 0) > 0 ? 'Fixed' : 'Extra as Actual / To pay'),
        freightCustomNote: (original as any).freightCustomNote || undefined,
        installationCharge: original.installationCharge != null ? Number(original.installationCharge) : 0,
        installationRatePerCubicle: original.installationRatePerCubicle != null ? Number(original.installationRatePerCubicle) : undefined,
        installationCubicleCount: original.installationCubicleCount != null ? Number(original.installationCubicleCount) : undefined,
        installationOption: (original as any).installationOption || 'Included',
        installationCustomNote: (original as any).installationCustomNote || undefined,
        billTo: original.parties.find((p) => p.partyRole === 'BILL_TO'),
        shipTo: original.parties.find((p) => p.partyRole === 'SHIP_TO'),
        items: original.items.map((it) => ({
          productId: it.productId,
          description: it.description,
          hsnSac: it.hsnSac,
          quantity: Number(it.quantity),
          unit: it.unit,
          rate: Number(it.rate),
          gstRate: Number(it.gstRate),
        })),
        terms: original.terms.map((t) => t.text),
      },
      userId
    );
  },

  async cancel(id: string, reason: string, userId: string) {
    const pi = await this.getById(id);
    if (pi.status === 'CANCELLED') {
      throw new Error('Proforma Invoice is already cancelled');
    }

    const updated = await prisma.proformaInvoice.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        statusHistory: {
          create: {
            fromStatus: pi.status,
            toStatus: 'CANCELLED',
            changedById: userId,
            comment: reason || 'Cancelled by Admin',
          },
        },
      },
    });

    await auditService.log({
      userId,
      action: 'CANCEL',
      module: 'Sales',
      entityType: 'ProformaInvoice',
      entityId: id,
      newData: { status: 'CANCELLED', reason },
    });

    return updated;
  },

  async getPdfHtml(id: string) {
    const pi = await this.getById(id);

    const billToParty = pi.parties.find((p) => p.partyRole === 'BILL_TO') || {
      partyName: pi.customer.legalName,
      addressLine: 'Registered Address',
      gstin: pi.customer.gstin,
      state: pi.placeOfSupply,
      stateCode: pi.placeOfSupplyStateCode,
      phone: pi.customer.phone,
      email: pi.customer.email,
    };

    const shipToParty = pi.parties.find((p) => p.partyRole === 'SHIP_TO') || billToParty;

    let qrDataUrl: string | undefined = undefined;
    try {
      const qr = await qrService.getOrCreateDocumentQr({
        documentType: 'PI',
        documentId: id,
        documentNumber: pi.piNumber,
        companyName: pi.companyProfile.companyName,
        partyName: billToParty?.partyName || pi.customer.legalName,
        date: pi.piDate.toISOString(),
        totalAmount: Number(pi.grandTotal),
        currency: pi.currency || 'INR',
        status: pi.status,
      });
      qrDataUrl = qr.qrDataUrl ? (qr.qrDataUrl.startsWith('data:') ? qr.qrDataUrl : await fetchImageAsDataUri(qr.qrDataUrl)) : undefined;
    } catch (qrErr) {
      console.error('Failed to getOrCreateDocumentQr for PI:', qrErr);
    }

    if (!qrDataUrl || !qrDataUrl.startsWith('data:')) {
      try {
        const fallbackVerifyUrl = `https://www.pacificproduct.in/verify/${encodeURIComponent(pi.piNumber)}`;
        qrDataUrl = await QRCode.toDataURL(fallbackVerifyUrl, {
          margin: 4,
          width: 360,
          errorCorrectionLevel: 'M',
          color: { dark: '#000000', light: '#ffffff' },
        });
      } catch (fallbackErr) {
        console.error('Failed to generate fallback QR code data URI:', fallbackErr);
      }
    }

    const signatories = (pi.companyProfile as any)?.signatories || [];
    const authSignatory =
      signatories.find((s: any) => s.isDefault && s.signatureUrl) ||
      signatories.find((s: any) => s.signatureUrl) ||
      signatories[0];
    const rawSignatureUrl = authSignatory?.signatureUrl || (pi.companyProfile as any)?.signatureUrl || undefined;
    const signatureUrl = rawSignatureUrl ? await fetchImageAsDataUri(rawSignatureUrl) : undefined;
    const rawLogoUrl = pi.companyProfile.logoUrl || undefined;
    const logoUrl = rawLogoUrl ? await fetchImageAsDataUri(rawLogoUrl) : undefined;
    const issuingStaffName =
      authSignatory?.name ||
      (pi.issuedBy
        ? `${pi.issuedBy.firstName} ${pi.issuedBy.lastName}`
        : pi.createdBy
        ? `${pi.createdBy.firstName} ${pi.createdBy.lastName}`
        : 'Ejajul Shaikh');
    const issuingStaffDesignation = authSignatory?.designation || 'Company Head';
    const issuingStaffPhone = authSignatory?.phone || pi.companyProfile.phone || '+91 9818592113 / 9882056529';

    const defaultBank = {
      bankName: 'Central Bank Of India',
      accountName: 'Pacific Restroom Cubicle & Locker Solutions',
      accountNumber: '3466708013',
      ifscCode: 'CBIN0283809',
      branch: 'B-20, Ganga Vihar, Gokalpuri, Delhi - 110094',
    };
    const primaryBank = pi.companyProfile.bankAccounts?.find((b) => b.isDefault) || pi.companyProfile.bankAccounts?.[0];
    const bankDetails = {
      bankName: primaryBank?.bankName || defaultBank.bankName,
      accountNumber: primaryBank?.accountNumber || defaultBank.accountNumber,
      ifscCode: primaryBank?.ifscCode || defaultBank.ifscCode,
      branch: primaryBank?.branch || defaultBank.branch,
      accountName: (primaryBank as any)?.accountName || pi.companyProfile.companyName || defaultBank.accountName,
    };

    const compAddr = pi.companyProfile.addresses?.find((a: any) => a.isDefault) || pi.companyProfile.addresses?.[0];
    const isKolkataPi =
      pi.companyProfileId === 'a25090ef-f6c0-407f-8b1e-1da8d506308c' ||
      pi.companyProfile?.stateCode === '19' ||
      pi.companyProfile?.entityCode === 'PPS-KOL' ||
      (pi.companyProfile?.companyName || '').toLowerCase().includes('kolkata') ||
      (pi.piNumber || '').startsWith('PPSK/');

    let companyAddress = '';
    if (compAddr) {
      const parts = [
        compAddr.addressLine1,
        compAddr.addressLine2,
        compAddr.city,
        compAddr.state ? `${compAddr.state}${compAddr.postalCode ? ` - ${compAddr.postalCode}` : ''}` : (compAddr.postalCode ? `PIN: ${compAddr.postalCode}` : '')
      ].filter(Boolean);
      companyAddress = parts.join(', ');
    }
    if (!companyAddress) {
      companyAddress = isKolkataPi
        ? 'Village Burirhat Bazar, P.O-Chowrashi, P.S- Deganga, Dist.-North 24 Paragana, Kolkata, West Bengal - 743424'
        : 'H-3, JR Complex, Gate No. 4, Melaram farm, Sewa Dham Rd, Mandoli, Delhi - 110093';
    }

    const customerPan =
      (billToParty as any)?.pan ||
      (billToParty?.gstin && billToParty.gstin.length === 15
        ? billToParty.gstin.substring(2, 12)
        : pi.customer.pan || undefined);

      const lockerCatalogModels = await prisma.websiteProduct.findMany({
        where: { category: { contains: 'Locker', mode: 'insensitive' } },
      }).catch(() => []);

      return pdfService.generatePiHtml({
        piNumber: pi.piNumber,
        piDate: pi.piDate.toISOString(),
        companyName: pi.companyProfile.companyName,
        companyAddress,
        companyGstin: pi.companyProfile.gstin || '07CIJPS1392A2Z9',
        companyPan: pi.companyProfile.pan || 'CIJPS1392A',
        companyPhone: pi.companyProfile.phone || undefined,
        companyEmail: pi.companyProfile.email || undefined,
        logoUrl,
        placeOfSupply: pi.placeOfSupply,
        placeOfSupplyStateCode: pi.placeOfSupplyStateCode,
        reverseCharge: pi.reverseCharge,
        modeOfTransport: pi.modeOfTransport || undefined,
        vehicleNumber: pi.vehicleNumber || undefined,
        grLrNumber: pi.grLrNumber || undefined,
        linkedPoNumber: pi.linkedPoNumber || undefined,
        linkedPoDate: pi.linkedPoDate ? pi.linkedPoDate.toISOString() : undefined,
        billTo: {
          name: billToParty?.partyName || pi.customer.legalName,
          address: billToParty?.addressLine || 'Registered Address',
          gstin: billToParty?.gstin || undefined,
          pan: customerPan,
          state: billToParty?.state || pi.placeOfSupply || 'Delhi',
          stateCode: billToParty?.stateCode || pi.placeOfSupplyStateCode || '07',
          phone: billToParty?.phone || undefined,
          email: billToParty?.email || undefined,
        },
        shipTo: {
          name: shipToParty?.partyName || billToParty?.partyName || pi.customer.legalName,
          address: shipToParty?.addressLine || billToParty?.addressLine || 'Delivery Address',
          gstin: shipToParty?.gstin || undefined,
          state: shipToParty?.state || billToParty?.state || pi.placeOfSupply || 'Delhi',
          stateCode: shipToParty?.stateCode || billToParty?.stateCode || pi.placeOfSupplyStateCode || '07',
          phone: shipToParty?.phone || undefined,
        },
        items: pi.items.map((it: any) => {
          const customSpecs = ((it as any).customSpecsJson as any) || {};
          const isCustomFromDesc = /\(\s*[^)]*\b(?:category|type)\s*:\s*custom\b[^)]*\)/i.test(it.description || '');
          const hasCustomScope = (pi.terms || []).some((t: any) => String(t?.text || '').includes('[PI_SCOPE:CUSTOM]'));
          const modelName = ((it as any).customModelName || (it as any).modelName || customSpecs.customModelName || customSpecs.modelName || '').trim();
          const isHardware = isHardwareItem(it, pi);
          const isLocker = isLockerItem(it, pi);
          const isBoardLine =
            ['4823', '4411'].includes(String(it.hsnSac || '').trim()) ||
            ['SQFT', 'SHEET'].includes(String(it.unit || '').toUpperCase().trim());
          const resolvedIsCustom = !isHardware && !isLocker && Boolean(
            (it as any).isCustom ||
            customSpecs.isCustom ||
            customSpecs.systemCategory === 'custom' ||
            (it as any).systemCategory === 'custom' ||
            isCustomFromDesc ||
            (hasCustomScope && !isBoardLine)
          );

          const matchedLockerModel = isLocker
            ? lockerCatalogModels.find((m) =>
                (it.modelId && (m.id === it.modelId || m.slug === it.modelId)) ||
                (modelName && m.title.toLowerCase().includes(modelName.toLowerCase())) ||
                (it.description && m.title.toLowerCase().includes(it.description.toLowerCase())) ||
                (it.description && it.description.toLowerCase().includes(m.title.toLowerCase()))
              )
            : null;

          let width = customSpecs.width;
          let depth = customSpecs.depth;
          let height = customSpecs.height;
          let boardThickness = it.boardThickness || customSpecs.boardThickness;

          if (matchedLockerModel && Array.isArray(matchedLockerModel.specifications)) {
            const specs = matchedLockerModel.specifications as any[];
            const findM = (p: string) => {
              const found = specs.find((s: any) => s.label && typeof s.label === 'string' && s.label.toLowerCase().includes(p.toLowerCase()));
              return found && typeof found.value === 'string' ? found.value.trim() : '';
            };
            const meta = specs.find((s: any) => s.label === '__hardware_meta')?.value || {};
            const modelW = (matchedLockerModel as any).width || meta.width || findM('unit / column width') || findM('standard width') || findM('width');
            const modelD = (matchedLockerModel as any).depth || meta.depth || findM('standard depth') || findM('depth');
            const modelH = (matchedLockerModel as any).height || meta.height || findM('standard height') || findM('height');
            const modelThick = (matchedLockerModel as any).boardThickness || meta.boardThickness || findM('board thickness') || findM('thickness');

            if (modelW) width = modelW;
            if (modelD) depth = modelD;
            if (modelH) height = modelH;
            if (modelThick) boardThickness = modelThick;
          }

          const tierRows = isLocker ? (parseFloat(String(it.unit).replace(/[^0-9.]/g, '')) || 1) : 1;
          const cleanW = (width ? String(width).replace(/[^0-9.]/g, '') : '') || '300';
          const cleanD = (depth ? String(depth).replace(/[^0-9.]/g, '') : '') || '450';
          const cleanH = (height ? String(height).replace(/[^0-9.]/g, '') : '') ||
            (it.cubicleSize && it.cubicleSize.match(/(\d+)\s*(?:mm)?\s*h/i)?.[1]) ||
            (it.overallHeight ? String(it.overallHeight).match(/^\s*(\d+)/)?.[1] : '') || '600';
          const numH = parseInt(cleanH) || 600;

          const compH = numH < 1000 ? numH : (tierRows > 1 ? Math.round(numH / tierRows) : numH);
          const totalH = numH < 1000 ? (tierRows > 1 ? compH * tierRows : compH) : numH;

          let cubicleSize = it.cubicleSize;
          let doorSize = it.doorSize;
          let overallHeight = it.overallHeight;

          if (isLocker) {
            cubicleSize = `${cleanW}mm W × ${cleanD}mm D × ${totalH}mm H`;
            overallHeight = `${totalH}mm`;
            doorSize = tierRows > 1
              ? `${tierRows} Tier Modular Doors (${cleanW}mm W × ${compH}mm H per door)`
              : `1 Tier Modular Door (${cleanW}mm W × ${compH}mm H)`;
          }

          return {
            serialNumber: it.serialNumber,
            description: it.description,
            hsnSac: it.hsnSac || undefined,
            quantity: Number(it.quantity),
            unit: it.unit,
            rate: Number(it.rate),
            amount: Number(it.amount),
            gstRate: Number(it.gstRate),
            taxableAmount: Number(it.taxableAmount),
            boardType: isHardware ? undefined : ((() => {
              const bt = it.boardType || (it as any).customSpecsJson?.boardType;
              return typeof bt === 'string' && bt.trim() ? bt.trim() : undefined;
            })()),
            boardThickness: isHardware ? undefined : ((isLocker ? (boardThickness || it.boardThickness) : it.boardThickness) || (it as any).customSpecsJson?.boardThickness || undefined),
            boardColor: isHardware ? undefined : (it.boardColor || (it as any).customSpecsJson?.boardColor || undefined),
            cubicleSize: ((isLocker ? cubicleSize : it.cubicleSize) || undefined),
            doorSize: isHardware ? undefined : ((isLocker ? doorSize : it.doorSize) || undefined),
            overallHeight: isHardware ? undefined : ((isLocker ? overallHeight : it.overallHeight) || undefined),
            hardwarePackage: it.hardwarePackage || (it as any).customSpecsJson?.hardwarePackage || undefined,
            customModelName: isHardware ? undefined : ((isLocker && matchedLockerModel?.title) ? matchedLockerModel.title : ((it as any).customModelName || (it as any).modelName || (it as any).customSpecsJson?.customModelName || undefined)),
            modelName: isHardware ? undefined : ((isLocker && matchedLockerModel?.title) ? matchedLockerModel.title : ((it as any).modelName || (it as any).customModelName || (it as any).customSpecsJson?.modelName || undefined)),
            isCustom: resolvedIsCustom,
            customSpecsJson: {
              ...customSpecs,
              isCustom: resolvedIsCustom || undefined,
              systemCategory: isHardware ? 'hardware' : isLocker ? 'locker' : (resolvedIsCustom ? 'custom' : customSpecs.systemCategory),
              width: isLocker ? `${cleanW}mm` : customSpecs.width,
              depth: isLocker ? `${cleanD}mm` : customSpecs.depth,
              height: isLocker ? `${compH}mm` : customSpecs.height,
              overallHeight: isLocker ? `${totalH}mm` : customSpecs.overallHeight,
              compartmentDimension: isLocker ? `${cleanW}mm W × ${cleanD}mm D × ${compH}mm H` : customSpecs.compartmentDimension,
              overallLockerDimension: isLocker ? `${cleanW}mm W × ${cleanD}mm D × ${totalH}mm H` : customSpecs.overallLockerDimension,
              customModelName: (isLocker && matchedLockerModel?.title) ? matchedLockerModel.title : customSpecs.customModelName,
              modelName: (isLocker && matchedLockerModel?.title) ? matchedLockerModel.title : customSpecs.modelName,
            },
            systemCategory: isHardware ? 'hardware' : isLocker ? 'locker' : (resolvedIsCustom ? 'custom' : ((it as any).systemCategory || customSpecs.systemCategory || undefined)),
          };
        }),
      taxSummary: pi.taxSummary.map((ts) => ({
        gstRate: Number(ts.gstRate),
        taxableAmount: Number(ts.taxableAmount),
        cgst: Number(ts.cgst),
        sgst: Number(ts.sgst),
        igst: Number(ts.igst),
        totalTax: Number(ts.totalTax),
      })),
      subtotal: Number(pi.subtotal),
      freightAmount: Number(pi.freightAmount || 0),
      freightTerms: (pi as any).freightTerms || (Number(pi.freightAmount || 0) > 0 ? 'Fixed' : 'Extra as Actual / To pay'),
      freightCustomNote: (pi as any).freightCustomNote || undefined,
      installationCharge: pi.installationCharge != null ? Number(pi.installationCharge) : 0,
      installationRatePerCubicle: pi.installationRatePerCubicle != null ? Number(pi.installationRatePerCubicle) : undefined,
      installationCubicleCount: pi.installationCubicleCount != null ? Number(pi.installationCubicleCount) : undefined,
      installationOption: (pi as any).installationOption || 'Included',
      installationCustomNote: (pi as any).installationCustomNote || undefined,
      cgstAmount: Number(pi.cgstAmount),
      sgstAmount: Number(pi.sgstAmount),
      igstAmount: Number(pi.igstAmount),
      totalTaxAmount: Number(pi.totalTaxAmount),
      roundingAdjustment: Number(pi.roundingAdjustment),
      grandTotal: Number(pi.grandTotal),
      currency: pi.currency,
      terms: pi.terms.map((t) => t.text),
      qrDataUrl,
      signatureUrl,
      issuingStaffName,
      issuingStaffDesignation,
      issuingStaffPhone,
      amountInWords: pi.amountInWords || numberToWords(Number(pi.grandTotal), pi.currency || 'INR'),
      accessoriesText: (pi as any).accessoriesText || (pi as any).notes || undefined,
      advanceRequiredAmount: Number(pi.advanceRequiredAmount) || Math.round(Number(pi.grandTotal) * 0.5),
      advancePercentage: Number(pi.advancePercentage) || 50,
      bankDetails,
    });
  },

  async update(id: string, data: any, userId?: string) {
    const existing = await prisma.proformaInvoice.findUnique({
      where: { id },
      include: {
        customer: true,
        companyProfile: true,
        parties: true,
        items: true,
        taxSummary: true,
        terms: true,
        paymentAllocations: true,
      },
    });

    if (!existing) {
      throw Object.assign(new Error('Proforma Invoice not found'), { status: 404 });
    }

    // Resolve safe userId to guarantee foreign key integrity
    let safeUserId: string | null = null;
    if (userId) {
      try {
        const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
        if (u) safeUserId = u.id;
      } catch {
        safeUserId = null;
      }
    }

    // Ensure initial version is archived before incrementing (only if on initial revision)
    if ((existing.revisionNumber || 1) <= 1) {
      await documentRevisionService.ensureInitialPiRevision(id, safeUserId || undefined).catch(() => {});
    }

    const nextRev = (existing.revisionNumber || 1) + 1;

    // Validate customerId if provided
    let customerIdToSet = existing.customerId;
    if (data.customerId) {
      const party = await prisma.businessParty.findUnique({ where: { id: data.customerId } });
      if (party) customerIdToSet = party.id;
    }

    // Validate companyProfileId if provided
    let companyProfileIdToSet = existing.companyProfileId;
    if (data.companyProfileId && typeof data.companyProfileId === 'string' && data.companyProfileId.trim().length > 0) {
      try {
        const comp = await prisma.companyProfile.findUnique({ where: { id: data.companyProfileId.trim() }, select: { id: true } });
        if (comp) companyProfileIdToSet = comp.id;
      } catch {}
    }

    // Validate linkedPoDate safely
    let linkedPoDateToSet = existing.linkedPoDate;
    if (data.linkedPoDate !== undefined) {
      if (data.linkedPoDate === null || data.linkedPoDate === '') {
        linkedPoDateToSet = null;
      } else {
        const d = new Date(data.linkedPoDate);
        if (!isNaN(d.getTime())) {
          linkedPoDateToSet = d;
        }
      }
    }

    const rawItems = Array.isArray(data.items) ? data.items : [];
    const candidateProductIds = rawItems
      .map((it: any) => it.productId)
      .filter((pid: any): pid is string => typeof pid === 'string' && pid.trim().length > 0);

    const validProductMap = new Set<string>();
    if (candidateProductIds.length > 0) {
      const dbProducts = await prisma.product.findMany({
        where: { id: { in: candidateProductIds } },
        select: { id: true },
      });
      dbProducts.forEach((p) => validProductMap.add(p.id));
    }

    const updatedPi = await prisma.$transaction(async (tx) => {
      let itemsUpdate: any = undefined;
      let taxSummaryUpdate: any = undefined;
      let subtotal = Number(existing.subtotal);
      let taxableAmount = Number(existing.taxableAmount);
      let freightAmountToSet = data.freightAmount !== undefined ? Number(data.freightAmount) : Number(existing.freightAmount || 0);
      let installationChargeToSet = data.installationCharge !== undefined ? Number(data.installationCharge) : Number(existing.installationCharge || 0);
      let installationRatePerCubicleToSet = data.installationRatePerCubicle !== undefined
        ? (data.installationRatePerCubicle != null ? Number(data.installationRatePerCubicle) : null)
        : (existing.installationRatePerCubicle != null ? Number(existing.installationRatePerCubicle) : null);
      let installationCubicleCountToSet = data.installationCubicleCount !== undefined
        ? (data.installationCubicleCount != null ? Number(data.installationCubicleCount) : null)
        : existing.installationCubicleCount;
      let totalTaxAmount = Number(existing.totalTaxAmount);
      let grandTotal = Number(existing.grandTotal);
      let amountInWords = existing.amountInWords;
      let cgstAmount = Number(existing.cgstAmount);
      let sgstAmount = Number(existing.sgstAmount);
      let igstAmount = Number(existing.igstAmount);
      let roundingAdjustment = Number(existing.roundingAdjustment);

      const cashReceivedInput = data.cashReceived !== undefined
        ? Number(data.cashReceived)
        : (data.advancePaymentMode === 'CASH' || existing.advancePaymentMode === 'CASH')
          ? Number(data.advanceReceivedAmount !== undefined ? data.advanceReceivedAmount : existing.advanceReceivedAmount)
          : 0;

      const hasNewItems = Boolean(data.items && Array.isArray(data.items));
      const shouldRecalculateTax = hasNewItems ||
        data.freightAmount !== undefined ||
        data.installationCharge !== undefined ||
        data.placeOfSupplyStateCode !== undefined ||
        data.companyProfileId !== undefined ||
        data.cashReceived !== undefined;

      if (shouldRecalculateTax) {
        let originStateCode = (existing.companyProfile?.stateCode || '07').trim();
        if (data.companyProfileId && data.companyProfileId !== existing.companyProfileId) {
          const newComp = await prisma.companyProfile.findUnique({ where: { id: data.companyProfileId } });
          if (newComp?.stateCode) originStateCode = newComp.stateCode.trim();
        }
        const buyerGstin = (data.billTo?.gstin || existing.parties?.find((p) => p.partyRole === 'BILL_TO')?.gstin || existing.customer?.gstin || '').trim().toUpperCase();
        const isDelhi = isDelhiGst(buyerGstin, data.placeOfSupplyStateCode || existing.placeOfSupplyStateCode, data.placeOfSupply || existing.placeOfSupply);

        let destinationStateCode = (data.placeOfSupplyStateCode || existing.placeOfSupplyStateCode || '').trim();
        if (buyerGstin.length >= 2) {
          destinationStateCode = isDelhi ? '07' : buyerGstin.slice(0, 2);
        } else {
          destinationStateCode = destinationStateCode || (isDelhi ? '07' : originStateCode);
        }

        const itemsToCalculate = hasNewItems
          ? rawItems.map((it: any) => {
              const isLocker = isLockerItem(it, { terms: data.terms || existing.terms });
              const tierRows = isLocker ? (parseFloat(String(it.unit).replace(/[^0-9.]/g, '')) || 1) : 1;
              const qty = Number(it.quantity) || 1;
              const rate = Number(it.rate) || 0;
              const calculatedAmount = isLocker ? (tierRows * qty * rate) : (qty * rate);
              const amount = it.amount !== undefined ? Number(it.amount) : calculatedAmount;
              return {
                productId: (it.productId && validProductMap.has(it.productId)) ? it.productId : null,
                description: it.description,
                quantity: qty,
                rate: rate,
                amount: amount,
                gstRate: Number(it.gstRate ?? 18),
              };
            })
          : existing.items.map((it: any) => {
              const isLocker = isLockerItem(it, { terms: data.terms || existing.terms });
              const tierRows = isLocker ? (parseFloat(String(it.unit).replace(/[^0-9.]/g, '')) || 1) : 1;
              const qty = Number(it.quantity) || 1;
              const rate = Number(it.rate) || 0;
              const calculatedAmount = isLocker ? (tierRows * qty * rate) : (qty * rate);
              const amount = it.amount !== undefined ? Number(it.amount) : (it.taxableAmount !== undefined ? Number(it.taxableAmount) : calculatedAmount);
              return {
                productId: it.productId,
                description: it.description,
                quantity: qty,
                rate: rate,
                amount: amount,
                gstRate: Number(it.gstRate ?? 18),
              };
            });

        const taxCalc = calculateGstTax({
          sellerStateCode: originStateCode,
          placeOfSupplyStateCode: destinationStateCode,
          buyerGstin,
          items: itemsToCalculate,
          freightAmount: freightAmountToSet,
          installationCharge: installationChargeToSet,
          isReverseCharge: Boolean(data.reverseCharge ?? existing.reverseCharge),
          cashReceived: cashReceivedInput,
        });

        if (hasNewItems) {
          await tx.proformaInvoiceItem.deleteMany({ where: { piId: id } });
          itemsUpdate = {
            create: taxCalc.items.map((it: any, idx: number) => ({
              serialNumber: idx + 1,
              productId: (rawItems[idx]?.productId && validProductMap.has(rawItems[idx]?.productId)) ? rawItems[idx]?.productId : null,
              description: String(it.description || rawItems[idx]?.description || 'Custom Item').trim() || 'Custom Item',
              hsnSac: String(rawItems[idx]?.hsnSac || it.hsnSac || '9403').trim() || '9403',
              quantity: Number(it.quantity) || 1,
              unit: String(rawItems[idx]?.unit || it.unit || 'NOS').trim() || 'NOS',
              rate: Number(it.rate) || 0,
              taxableAmount: Number(it.taxableAmount) || 0,
              gstRate: Number(it.gstRate ?? 18),
              cgst: Number(it.cgst || 0),
              sgst: Number(it.sgst || 0),
              igst: Number(it.igst || 0),
              totalAmount: Number(it.totalAmount) || 0,
              amount: Number(it.amount) || 0,
              boardType: typeof rawItems[idx]?.boardType === 'string' && rawItems[idx].boardType.trim() ? rawItems[idx].boardType.trim() : null,
              boardThickness: rawItems[idx]?.boardThickness || null,
              boardColor: rawItems[idx]?.boardColor || null,
              cubicleSize: rawItems[idx]?.cubicleSize || null,
              doorSize: rawItems[idx]?.doorSize || null,
              overallHeight: rawItems[idx]?.overallHeight || null,
              hardwarePackage: rawItems[idx]?.hardwarePackage || null,
            })),
          };
        }

        await tx.proformaInvoiceTaxSummary.deleteMany({ where: { piId: id } });
        taxSummaryUpdate = {
          create: taxCalc.taxSummary.map((ts: any) => ({
            gstRate: Number(ts.gstRate) || 18,
            taxableAmount: Number(ts.taxableAmount) || 0,
            cgst: Number(ts.cgst) || 0,
            sgst: Number(ts.sgst) || 0,
            igst: Number(ts.igst) || 0,
            totalTax: Number(ts.totalTax) || 0,
          })),
        };

        subtotal = taxCalc.subtotal;
        taxableAmount = taxCalc.totalTaxableAmount;
        freightAmountToSet = taxCalc.freightAmount;
        installationChargeToSet = taxCalc.installationCharge;
        cgstAmount = taxCalc.cgstAmount;
        sgstAmount = taxCalc.sgstAmount;
        igstAmount = taxCalc.igstAmount;
        totalTaxAmount = taxCalc.totalTaxAmount;
        roundingAdjustment = taxCalc.roundingAdjustment;
        grandTotal = taxCalc.grandTotal;
        amountInWords = numberToWords(grandTotal, existing.currency || 'INR');
      }

      const updated = await tx.proformaInvoice.update({
        where: { id },
        data: {
          revisionNumber: nextRev,
          customerId: customerIdToSet,
          companyProfileId: companyProfileIdToSet,
          placeOfSupply: data.placeOfSupply ?? existing.placeOfSupply,
          placeOfSupplyStateCode: data.placeOfSupplyStateCode ?? existing.placeOfSupplyStateCode,
          modeOfTransport: data.modeOfTransport ?? existing.modeOfTransport,
          vehicleNumber: data.vehicleNumber ?? existing.vehicleNumber,
          grLrNumber: data.grLrNumber ?? existing.grLrNumber,
          linkedPoNumber: data.linkedPoNumber ?? existing.linkedPoNumber,
          linkedPoDate: linkedPoDateToSet,
          status: data.status ?? existing.status,
          subtotal,
          freightAmount: freightAmountToSet,
          freightTerms: data.freightTerms !== undefined ? data.freightTerms : (existing as any).freightTerms,
          freightCustomNote: data.freightCustomNote !== undefined ? data.freightCustomNote : (existing as any).freightCustomNote,
          taxableAmount,
          installationCharge: installationChargeToSet,
          installationRatePerCubicle: installationRatePerCubicleToSet,
          installationCubicleCount: installationCubicleCountToSet,
          installationOption: data.installationOption !== undefined ? data.installationOption : (existing as any).installationOption,
          installationCustomNote: data.installationCustomNote !== undefined ? data.installationCustomNote : (existing as any).installationCustomNote,
          cgstAmount,
          sgstAmount,
          igstAmount,
          totalTaxAmount,
          roundingAdjustment,
          grandTotal,
          amountInWords,
          advancePercentage: data.advancePercentage !== undefined ? Number(data.advancePercentage) : existing.advancePercentage,
          advanceRequiredAmount: data.advanceRequiredAmount !== undefined ? Number(data.advanceRequiredAmount) : existing.advanceRequiredAmount,
          ...(data.advanceReceivedAmount !== undefined || cashReceivedInput > 0 ? {
            advanceReceivedAmount: (existing.paymentAllocations && existing.paymentAllocations.length > 0)
              ? Math.max(
                  existing.paymentAllocations.reduce((sum: number, a: any) => sum + Number(a.allocatedAmount || 0), 0),
                  Number(data.advanceReceivedAmount ?? existing.advanceReceivedAmount ?? 0),
                  cashReceivedInput
                )
              : (cashReceivedInput > 0 ? cashReceivedInput : Number(data.advanceReceivedAmount || existing.advanceReceivedAmount || 0)),
            advancePaymentMode: (cashReceivedInput > 0 && !existing.advancePaymentMode) ? 'CASH' : (data.advancePaymentMode || (existing as any).advancePaymentMode),
            advancePaymentStatus: data.advancePaymentStatus || (existing as any).advancePaymentStatus,
          } : {}),
          ...(data.status && data.status !== existing.status ? {
            statusHistory: {
              create: {
                fromStatus: existing.status,
                toStatus: data.status,
                changedById: safeUserId,
                comment: data.notes || `Status updated to ${data.status}`,
              },
            },
          } : {}),
          ...(itemsUpdate ? { items: itemsUpdate } : {}),
          ...(taxSummaryUpdate ? { taxSummary: taxSummaryUpdate } : {}),
        },
        include: { items: true, taxSummary: true, customer: true, terms: true, parties: true },
      });

      // Update terms if provided
      if (data.terms && Array.isArray(data.terms)) {
        await tx.proformaInvoiceTerm.deleteMany({ where: { piId: id } });
        const termRows = data.terms
          .map((t: any, idx: number) => {
            const str = typeof t === 'string' ? t.trim() : (t && typeof t.text === 'string' ? t.text.trim() : '');
            return str ? { piId: id, clauseNumber: idx + 1, text: str } : null;
          })
          .filter(Boolean);
        if (termRows.length > 0) {
          await tx.proformaInvoiceTerm.createMany({ data: termRows as any });
        }
      }

      // Update parties if provided
      if (data.billTo || data.shipTo) {
        await tx.proformaInvoiceParty.deleteMany({ where: { piId: id } });
        const partiesToCreate = [];
        const partyGstin = (data.billTo?.gstin || existing.parties?.find((p) => p.partyRole === 'BILL_TO')?.gstin || existing.customer?.gstin || '').trim().toUpperCase();
        const partyPosCode = partyGstin.length >= 2 ? (partyGstin.startsWith('07') ? '07' : partyGstin.slice(0, 2)) : (data.placeOfSupplyStateCode || existing.placeOfSupplyStateCode || '07');
        const partyPosName = partyGstin.startsWith('07') ? 'Delhi' : (GST_STATE_CODE_MAP[partyPosCode] || data.placeOfSupply || existing.placeOfSupply || 'Delhi');

        if (data.billTo) {
          partiesToCreate.push({
            piId: id,
            partyRole: 'BILL_TO',
            partyName: String(data.billTo.partyName || existing.customer?.legalName || 'Customer Billing Party').trim() || 'Customer Billing Party',
            gstin: data.billTo.gstin ? String(data.billTo.gstin).toUpperCase().trim() : undefined,
            addressLine: String(data.billTo.addressLine || 'Registered Address').trim() || 'Registered Address',
            state: String(data.billTo.state || partyPosName || 'Delhi').trim() || 'Delhi',
            stateCode: data.billTo.stateCode ? String(data.billTo.stateCode).trim() : partyPosCode,
            phone: data.billTo.phone ? String(data.billTo.phone).trim() : null,
            email: data.billTo.email ? String(data.billTo.email).trim() : null,
          });
        }
        if (data.shipTo) {
          partiesToCreate.push({
            piId: id,
            partyRole: 'SHIP_TO',
            partyName: String(data.shipTo.partyName || data.billTo?.partyName || existing.customer?.legalName || 'Delivery Site').trim() || 'Delivery Site',
            gstin: data.shipTo.gstin ? String(data.shipTo.gstin).toUpperCase().trim() : undefined,
            addressLine: String(data.shipTo.addressLine || data.billTo?.addressLine || 'Delivery Address').trim() || 'Delivery Address',
            state: String(data.shipTo.state || data.billTo?.state || partyPosName || 'Delhi').trim() || 'Delhi',
            stateCode: data.shipTo.stateCode ? String(data.shipTo.stateCode).trim() : (data.billTo?.stateCode ? String(data.billTo.stateCode).trim() : partyPosCode),
            phone: data.shipTo.phone ? String(data.shipTo.phone).trim() : (data.billTo?.phone ? String(data.billTo.phone).trim() : null),
          });
        }
        if (partiesToCreate.length > 0) {
          await tx.proformaInvoiceParty.createMany({ data: partiesToCreate });
        }
      }

      if (safeUserId) {
        await auditService.logMutation({
          userId: safeUserId,
          action: 'UPDATE',
          module: 'Sales',
          entityType: 'ProformaInvoice',
          entityId: id,
          newData: { grandTotal, piNumber: updated.piNumber },
        }).catch((auditErr) => {
          console.warn('[PIService] Non-fatal: auditLog failed on update:', auditErr);
        });
      }

      return updated;
    }, {
      maxWait: 15000,
      timeout: 45000,
    });

    // Automatically snapshot new revision using already-loaded updatedPi data
    // This eliminates redundant database lookups and makes revision creation instantaneous!
    try {
      const fullCompanyProfile = existing.companyProfile || (companyProfileIdToSet ? await prisma.companyProfile.findUnique({ where: { id: companyProfileIdToSet }, include: { addresses: true, signatories: true, bankAccounts: true } }) : null);

      const snapshot = {
        id: updatedPi.id,
        piNumber: updatedPi.piNumber,
        revisionNumber: nextRev,
        piDate: updatedPi.piDate,
        status: updatedPi.status,
        placeOfSupply: updatedPi.placeOfSupply,
        placeOfSupplyStateCode: updatedPi.placeOfSupplyStateCode,
        reverseCharge: updatedPi.reverseCharge,
        modeOfTransport: updatedPi.modeOfTransport,
        vehicleNumber: updatedPi.vehicleNumber,
        grLrNumber: updatedPi.grLrNumber,
        linkedPoNumber: updatedPi.linkedPoNumber,
        linkedPoDate: updatedPi.linkedPoDate,
        subtotal: Number(updatedPi.subtotal),
        freightAmount: Number(updatedPi.freightAmount || 0),
        freightTerms: updatedPi.freightTerms,
        freightCustomNote: updatedPi.freightCustomNote,
        installationCharge: updatedPi.installationCharge != null ? Number(updatedPi.installationCharge) : 0,
        installationRatePerCubicle: updatedPi.installationRatePerCubicle != null ? Number(updatedPi.installationRatePerCubicle) : null,
        installationCubicleCount: updatedPi.installationCubicleCount,
        installationOption: updatedPi.installationOption,
        installationCustomNote: updatedPi.installationCustomNote,
        taxableAmount: Number(updatedPi.taxableAmount || 0),
        cgstAmount: Number(updatedPi.cgstAmount || 0),
        sgstAmount: Number(updatedPi.sgstAmount || 0),
        igstAmount: Number(updatedPi.igstAmount || 0),
        totalTaxAmount: Number(updatedPi.totalTaxAmount || 0),
        roundingAdjustment: Number(updatedPi.roundingAdjustment || 0),
        grandTotal: Number(updatedPi.grandTotal || 0),
        amountInWords: updatedPi.amountInWords,
        currency: updatedPi.currency,
        advancePercentage: Number(updatedPi.advancePercentage || 50),
        advanceRequiredAmount: Number(updatedPi.advanceRequiredAmount || 0),
        advanceReceivedAmount: Number(updatedPi.advanceReceivedAmount || 0),
        advancePaymentStatus: updatedPi.advancePaymentStatus,
        advancePaymentDate: updatedPi.advancePaymentDate,
        advancePaymentReference: updatedPi.advancePaymentReference,
        advancePaymentMode: updatedPi.advancePaymentMode,
        customer: updatedPi.customer || existing.customer,
        companyProfile: fullCompanyProfile,
        parties: updatedPi.parties || existing.parties,
        items: (updatedPi.items || []).map((it: any) => ({
          serialNumber: it.serialNumber,
          productId: it.productId,
          description: it.description,
          hsnSac: it.hsnSac,
          quantity: Number(it.quantity),
          unit: it.unit,
          rate: Number(it.rate),
          amount: Number(it.amount),
          gstRate: Number(it.gstRate),
          taxableAmount: Number(it.taxableAmount),
          cgst: Number(it.cgst),
          sgst: Number(it.sgst),
          igst: Number(it.igst),
          totalAmount: Number(it.totalAmount),
          boardType: it.boardType,
          boardThickness: it.boardThickness,
          boardColor: it.boardColor,
          cubicleSize: it.cubicleSize,
          doorSize: it.doorSize,
          overallHeight: it.overallHeight,
          hardwarePackage: it.hardwarePackage,
        })),
        taxSummary: (updatedPi.taxSummary || []).map((ts: any) => ({
          gstRate: Number(ts.gstRate),
          taxableAmount: Number(ts.taxableAmount),
          cgst: Number(ts.cgst),
          sgst: Number(ts.sgst),
          igst: Number(ts.igst),
          totalTax: Number(ts.totalTax),
        })),
        terms: (updatedPi.terms || []).map((t: any) => ({
          clauseNumber: t.clauseNumber,
          text: t.text,
        })),
        snapshotCreatedAt: new Date().toISOString(),
      };

      await documentRevisionService.createPiRevision(
        id,
        nextRev,
        data.revisionReason || data.reason || `Revision ${nextRev}`,
        safeUserId || undefined,
        snapshot
      );
    } catch (revErr) {
      console.warn(`[PIService] Warning: Failed to archive revision ${nextRev} for PI ${id}:`, revErr);
    }

    return updatedPi;
  },

  async delete(id: string, userId?: string) {
    const existing = await prisma.proformaInvoice.findUnique({
      where: { id },
      include: { paymentAllocations: true },
    });

    if (!existing) {
      return { success: true };
    }

    // 1. Find and cleanly delete all payments linked to this PI (advance payments and allocated receipts)
    const linkedAllocations = await prisma.paymentAllocation.findMany({
      where: {
        OR: [
          { proformaInvoiceId: id },
          { documentType: 'PI', documentId: id },
        ],
      },
      include: {
        payment: {
          include: { allocations: true },
        },
      },
    }).catch(() => []);

    // Also find payments recorded for this customer that explicitly reference this PI by number or advance ref
    const directNotePayments = await prisma.payment.findMany({
      where: {
        partyId: existing.customerId,
        OR: [
          { notes: { contains: existing.piNumber } },
          ...(existing.advancePaymentReference ? [{ referenceNumber: existing.advancePaymentReference }] : []),
        ],
      },
      include: { allocations: true },
    }).catch(() => []);

    // Collect distinct payment records
    const paymentMap = new Map<string, any>();
    linkedAllocations.forEach((a: any) => {
      if (a.payment) paymentMap.set(a.payment.id, a.payment);
    });
    directNotePayments.forEach((p: any) => {
      paymentMap.set(p.id, p);
    });

    for (const payment of paymentMap.values()) {
      // Check if this payment is solely for this PI (or has 0 other allocations)
      const otherAllocations = (payment.allocations || []).filter(
        (a: any) => a.proformaInvoiceId !== id && !(a.documentType === 'PI' && a.documentId === id)
      );

      if (otherAllocations.length === 0 || payment.paymentType === 'ADVANCE') {
        // Payment is purely for this PI -> Delete transactions, allocations, and the payment itself!
        await prisma.financialTransaction.deleteMany({ where: { paymentId: payment.id } }).catch(() => {});
        await prisma.paymentAllocation.deleteMany({ where: { paymentId: payment.id } }).catch(() => {});
        await prisma.payment.delete({ where: { id: payment.id } }).catch(() => {});
      } else {
        // Payment has allocations to other documents -> Delete only this PI's allocation and restore unallocated balance
        const thisPiAllocTotal = (payment.allocations || [])
          .filter((a: any) => a.proformaInvoiceId === id || (a.documentType === 'PI' && a.documentId === id))
          .reduce((sum: number, a: any) => sum + Number(a.allocatedAmount || 0), 0);

        await prisma.paymentAllocation.deleteMany({
          where: {
            paymentId: payment.id,
            OR: [
              { proformaInvoiceId: id },
              { documentType: 'PI', documentId: id },
            ],
          },
        }).catch(() => {});

        const newUnallocated = Number(payment.unallocatedAmount || 0) + thisPiAllocTotal;
        await prisma.payment.update({
          where: { id: payment.id },
          data: { unallocatedAmount: newUnallocated },
        }).catch(() => {});
      }
    }

    // Clean up any remaining allocations & receivables for this PI
    await prisma.paymentAllocation.deleteMany({
      where: {
        OR: [
          { proformaInvoiceId: id },
          { documentType: 'PI', documentId: id },
        ],
      },
    }).catch(() => {});
    await prisma.receivableEntry.deleteMany({ where: { proformaInvoiceId: id } }).catch(() => {});

    // 2. Clean up payment followups & their logs
    const followups = await prisma.paymentFollowup.findMany({
      where: { proformaInvoiceId: id },
      select: { id: true },
    }).catch(() => []);
    if (followups && followups.length > 0) {
      const followupIds = followups.map((f) => f.id);
      await prisma.paymentFollowupLog.deleteMany({ where: { followupId: { in: followupIds } } }).catch(() => {});
      await prisma.paymentFollowupReminder.deleteMany({ where: { followupId: { in: followupIds } } }).catch(() => {});
      await prisma.paymentFollowup.deleteMany({ where: { id: { in: followupIds } } }).catch(() => {});
    }

    // 3. Clean up QR Codes and Scan Logs
    const qrCodes = await prisma.qrCode.findMany({
      where: { OR: [{ proformaInvoiceId: id }, { entityType: 'PI', entityId: id }] },
      select: { id: true },
    }).catch(() => []);
    if (qrCodes && qrCodes.length > 0) {
      const qrCodeIds = qrCodes.map((q) => q.id);
      await prisma.qrScanLog.deleteMany({ where: { qrCodeId: { in: qrCodeIds } } }).catch(() => {});
      await prisma.qrCode.deleteMany({ where: { id: { in: qrCodeIds } } }).catch(() => {});
    }

    // 4. Clean up Document Verification Tokens
    await prisma.documentVerificationToken.deleteMany({
      where: { OR: [{ proformaInvoiceId: id }, { documentType: 'PI', documentId: id }] },
    }).catch(() => {});

    // 5. Clean up PI child items using the schema foreign key: piId
    await prisma.proformaInvoiceTaxSummary.deleteMany({ where: { piId: id } });
    await prisma.proformaInvoiceItem.deleteMany({ where: { piId: id } });
    await prisma.proformaInvoiceParty.deleteMany({ where: { piId: id } });
    await prisma.proformaInvoiceTerm.deleteMany({ where: { piId: id } });
    await prisma.proformaInvoiceStatusHistory.deleteMany({ where: { piId: id } });

    // 6. Delete the Proforma Invoice
    await prisma.proformaInvoice.delete({ where: { id } });

    if (userId) {
      await auditService.logMutation({
        userId,
        action: 'DELETE',
        module: 'Sales',
        entityType: 'ProformaInvoice',
        entityId: id,
        oldData: { piNumber: existing.piNumber },
      }).catch(() => {});
    }

    return { success: true };
  },

  /**
   * Generates a Proforma Invoice from an accepted Sales Quotation.
   * Delinks direct Quote->Order flow by enforcing the Quote -> PI step.
   */
  async createFromQuotation(quotation: any, userId?: string) {
    const customer = quotation.customer;
    const billingAddress = customer?.addresses?.find((a: any) => a.isDefaultBilling || a.addressType === 'BILLING') || customer?.addresses?.[0];
    const shippingAddress = customer?.addresses?.find((a: any) => a.isDefaultShipping || a.addressType === 'SHIPPING');

    const customerGstin = (quotation.customerGstin || customer?.gstin || '').trim().toUpperCase();
    const rawPosState = quotation.recipientAddress?.split(',').pop()?.trim() || billingAddress?.state || shippingAddress?.state || 'Delhi';
    const isDelhi = isDelhiGst(customerGstin, billingAddress?.stateCode, rawPosState);
    const placeOfSupplyStateCode = isDelhi
      ? '07'
      : (customerGstin.length >= 2 ? customerGstin.slice(0, 2) : (billingAddress?.stateCode || shippingAddress?.stateCode || '07'));
    const placeOfSupply = isDelhi ? 'Delhi' : (GST_STATE_CODE_MAP[placeOfSupplyStateCode] || rawPosState);

    const grandTotal = Number(quotation.grandTotal) || 0;
    const advancePercentage = 50;
    const advanceRequiredAmount = Math.round(grandTotal * 0.5);

    // Build Billing Address string including PAN & Pincode
    const billAddressParts = [
      quotation.recipientAddress || billingAddress?.addressLine1,
      billingAddress?.addressLine2,
      billingAddress?.city,
      billingAddress?.state,
      billingAddress?.postalCode ? `PIN: ${billingAddress.postalCode}` : '',
      customer?.pan ? `PAN: ${customer.pan}` : '',
    ].filter(Boolean);
    const billAddressLine = billAddressParts.join(', ') || 'Registered Billing Address';

    // Build Delivery Address string
    const shipAddressParts = shippingAddress
      ? [
          shippingAddress.addressLine1,
          shippingAddress.addressLine2,
          shippingAddress.city,
          shippingAddress.state,
          shippingAddress.postalCode ? `PIN: ${shippingAddress.postalCode}` : '',
        ].filter(Boolean)
      : [quotation.recipientAddress || billingAddress?.addressLine1, billingAddress?.city, billingAddress?.state].filter(Boolean);
    const shipAddressLine = shipAddressParts.join(', ') || 'Delivery Site Address';

    // Check if quotation already has explicit hardware line items
    const quotationHasHardware = (quotation.items || []).some((item: any) =>
      item.itemType === 'hardware' ||
      ['8302', '7610', '3925'].some((h) => String(item.hsnSac || '').startsWith(h)) ||
      (item.description && (
        item.description.toLowerCase().includes('hinge') ||
        item.description.toLowerCase().includes('clamp') ||
        item.description.toLowerCase().includes('fastener') ||
        item.description.toLowerCase().includes('indicator lock')
      ))
    );

    // Map items with full cubicle specifications and auto-generate individual hardware line items!
    const piItems: any[] = [];
    (quotation.items || []).forEach((it: any) => {
      let desc = it.description || it.productName || 'Pacific Restroom Cubicle System';

      // Strip legacy spec block and unwanted door/hardware strings
      desc = desc
        .replace(/\s*\|\s*Door:\s*N\/A(?:\s*\(Divider\s*Screen\))?/gi, '')
        .replace(/Door:\s*N\/A(?:\s*\(Divider\s*Screen\))?\s*\|\s*/gi, '')
        .replace(/Door:\s*N\/A(?:\s*\(Divider\s*Screen\))?/gi, '')
        .replace(/\s*\|\s*Hardware:\s*Grade\s*304\s*Wall\s*Clamps[^\)|]*/gi, '')
        .replace(/Hardware:\s*Grade\s*304\s*Wall\s*Clamps[^\)|]*\s*\|\s*/gi, '')
        .replace(/Hardware:\s*Grade\s*304\s*Wall\s*Clamps[^\)|]*/gi, '')
        .replace(/\s*\(\s*(?:Model|Make|Board|Material|Color|Thickness|Size|Door|Height|Hardware|Type|Category)\s*:[\s\S]*?\)$/gi, '')
        .trim();

      const descLower = (it.description || it.productName || '').toLowerCase();
      const isHardware = isHardwareItem(it, quotation);
      const isUrinal =
        !isHardware && (
          it.systemCategory === 'ump' ||
          descLower.includes('urinal') ||
          descLower.includes('ump') ||
          descLower.includes('divider screen')
        );
      const isLocker = isLockerItem(it, quotation);

      const isCustomItem = !isHardware && !isLocker && Boolean(
        it.isCustom ||
        it.customSpecsJson?.isCustom ||
        it.customSpecsJson?.systemCategory === 'custom' ||
        it.systemCategory === 'custom'
      );

      const specs: string[] = [];
      if (isCustomItem) specs.push('Category: custom');
      if (typeof it.boardType === 'string' && it.boardType.trim()) specs.push(`Board: ${it.boardType.trim()}`);
      if (it.boardThickness) specs.push(`Thickness: ${it.boardThickness}`);
      if (it.boardColor && it.boardColor.toLowerCase() !== 'not confirmed') specs.push(`Color: ${it.boardColor}`);
      if (it.cubicleSize) specs.push(`Size: ${it.cubicleSize}`);

      const doorVal = (it.doorSize || '').trim();
      const isDoorIgnored = !doorVal ||
        isUrinal ||
        doorVal.toLowerCase().includes('n/a') ||
        doorVal.toLowerCase().includes('divider screen');
      if (!isDoorIgnored) {
        specs.push(`Door: ${doorVal}`);
      }

      if (it.overallHeight) specs.push(`Height: ${it.overallHeight}`);

      const hwVal = (it.hardwarePackage || '').trim();
      const isHwIgnored = !hwVal ||
        isUrinal ||
        hwVal.toLowerCase().includes('wall clamps') ||
        hwVal.toLowerCase().includes('cantilever') ||
        hwVal.toLowerCase().includes('golden, black, ss') ||
        hwVal.toLowerCase().includes('ss 304') ||
        hwVal.toLowerCase().includes('satin/brushed');
      if (!isHwIgnored) {
        specs.push(`Hardware: ${hwVal}`);
      }

      if (specs.length > 0) {
        desc += `\n(${specs.join(' | ')})`;
      }
      const qty = Number(it.quantity) || 1;
      piItems.push({
        productId: it.productId || null,
        description: desc,
        hsnSac: it.hsnSac || (isHardware ? '8302' : '9403'),
        quantity: qty,
        unit: it.unit || 'NOS',
        rate: Number(it.rate) || 0,
        gstRate: Number(it.gstRate) || 18,
        boardType: typeof it.boardType === 'string' && it.boardType.trim() ? it.boardType.trim() : null,
        boardThickness: it.boardThickness || null,
        boardColor: it.boardColor || null,
        cubicleSize: it.cubicleSize || null,
        doorSize: isDoorIgnored ? null : it.doorSize,
        overallHeight: it.overallHeight || null,
        hardwarePackage: isHwIgnored ? null : it.hardwarePackage,
      });

      // Individual hardware line items for cubicle only if not already present in quotation
      if (!quotationHasHardware && !isUrinal && !isLocker && !isHardware) {
        const hardwareDefaults = [
          { name: 'Gravity Hinges (Self-Closing Pair with Nylon Cam)', unit: 'PAIR', hsn: '8302', qty: 1 },
          { name: 'Occupancy Indicator Lock with Emergency Release', unit: 'SET', hsn: '8302', qty: 1 },
          { name: 'Ergonomic Door Pull Handle / Knob', unit: 'NOS', hsn: '8302', qty: 1 },
          { name: 'Coat Hook with Integrated Rubber Buffer Stop', unit: 'NOS', hsn: '8302', qty: 1 },
          { name: 'Adjustable Supporting Legs (100–150mm ground clearance)', unit: 'NOS', hsn: '8302', qty: 2 },
          { name: 'Continuous Top Headrail Stabilizer Box Extrusion', unit: 'RMT', hsn: '7610', qty: 1 },
          { name: 'Wall Fixing U-Channels & SS 304 Fasteners Pack', unit: 'SET', hsn: '8302', qty: 1 },
        ];
        hardwareDefaults.forEach((hw) => {
          piItems.push({
            productId: null,
            description: hw.name,
            hsnSac: hw.hsn,
            quantity: hw.qty * qty,
            unit: hw.unit,
            rate: 0,
            gstRate: 18,
          });
        });
      }
    });

    // 6 Official Commercial Terms & Conditions
    const terms = [
      quotation.paymentTerms ? `Payment Terms: ${quotation.paymentTerms}` : 'Payment Terms: 50% Advance along with confirmed Purchase Order. Balance 50% prior to dispatch.',
      quotation.deliveryTerms ? `Delivery Terms: ${quotation.deliveryTerms}` : 'Delivery Terms: 2-3 weeks from receipt of advance, approved shop drawings, and color confirmation.',
      quotation.warrantyText ? `Warranty: ${quotation.warrantyText}` : 'Warranty: We provide ten (10) years of warranty for partitions against any moisture-related defects and one (1) year warranty for workmanship and hardware against manufacturing defects.',
      'Goods once fabricated to custom restroom sizes cannot be cancelled or exchanged.',
      'GST and transport charges applicable as per statutory rates.',
      'Subject to Delhi/NCR jurisdiction.',
    ];

    const piData = {
      companyProfileId: quotation.companyProfileId,
      customerId: quotation.customerId,
      quotationId: quotation.id,
      quotationRef: quotation.referenceNumber,
      placeOfSupply,
      placeOfSupplyStateCode,
      reverseCharge: false,
      freightAmount: Number(quotation.freightAmount) || 0,
      freightTerms: quotation.freightTerms || (Number(quotation.freightAmount || 0) > 0 ? 'Fixed' : 'Extra as Actual / To pay'),
      installationCharge: Number(quotation.installationCharge) || 0,
      installationRatePerCubicle: quotation.installationRatePerCubicle ? Number(quotation.installationRatePerCubicle) : undefined,
      installationCubicleCount: quotation.installationCubicleCount ? Number(quotation.installationCubicleCount) : undefined,
      installationOption: quotation.installationOption || 'Included',
      installationCustomNote: quotation.installationCustomNote || undefined,
      advancePercentage,
      advanceRequiredAmount,
      advanceReceivedAmount: 0,
      advancePaymentStatus: 'PENDING',
      billTo: {
        partyName: quotation.recipientName || customer?.legalName || 'Valued Customer',
        addressLine: billAddressLine,
        state: isDelhi ? 'Delhi' : (billingAddress?.state || GST_STATE_CODE_MAP[placeOfSupplyStateCode] || 'Delhi'),
        stateCode: placeOfSupplyStateCode,
        gstin: quotation.customerGstin || customer?.gstin,
        phone: quotation.recipientPhone || customer?.phone,
        email: quotation.recipientEmail || customer?.email,
      },
      shipTo: {
        partyName: quotation.recipientName || customer?.legalName || 'Valued Customer',
        addressLine: shipAddressLine,
        state: isDelhi ? 'Delhi' : (shippingAddress?.state || billingAddress?.state || GST_STATE_CODE_MAP[placeOfSupplyStateCode] || 'Delhi'),
        stateCode: shippingAddress?.stateCode || placeOfSupplyStateCode,
        gstin: quotation.customerGstin || customer?.gstin,
        phone: quotation.recipientPhone || customer?.phone,
      },
      items: piItems,
      terms,
    };

    const pi = await this.create(piData, userId);

    // Update quotation status to CONVERTED and link convertedPiId
    await prisma.salesQuotation.update({
      where: { id: quotation.id },
      data: {
        status: 'CONVERTED',
        convertedPiId: pi.id,
      },
    });

    return pi;
  },

  /**
   * Advance Payment Tracking System for Proforma Invoices.
   * Records receipt of advance funds, updates payment status, logs transaction & allocation.
   */
  async recordAdvancePayment(
    id: string,
    paymentData: {
      amount: number;
      paymentDate?: string;
      paymentMode?: string;
      referenceNumber?: string;
      notes?: string;
    },
    userId?: string
  ) {
    const pi = await this.getById(id);
    const amount = Number(paymentData.amount);
    if (!amount || amount <= 0) {
      throw new Error('Valid advance payment amount is required');
    }

    const currentAllocated = (pi.paymentAllocations || []).reduce(
      (sum: number, a: any) => sum + Number(a.allocatedAmount || 0),
      0
    );
    const currentReceived = Math.max(currentAllocated, Number(pi.advanceReceivedAmount) || 0);
    const newReceived = Math.round((currentReceived + amount) * 100) / 100;

    const rawBasic = Number(pi.subtotal || 0) + Number(pi.freightAmount || 0) + Number(pi.installationCharge || 0);
    const taxable = Number(pi.taxableAmount || 0);
    const cashDeductionFromTax = Math.max(0, Math.round((rawBasic - taxable) * 100) / 100);
    const cashFromAdvance = (pi.advancePaymentMode === 'CASH' && Number(pi.advanceReceivedAmount || 0) > 0)
      ? Number(pi.advanceReceivedAmount)
      : 0;
    const cashPaymentAmount = cashDeductionFromTax > 0 ? cashDeductionFromTax : cashFromAdvance;
    const totalBill = (pi.advancePaymentMode === 'CASH' && cashPaymentAmount > 0)
      ? Math.round((Number(pi.grandTotal || 0) + cashPaymentAmount) * 100) / 100
      : Number(pi.grandTotal || 0);

    const required = Number(pi.advanceRequiredAmount) || (totalBill * (Number(pi.advancePercentage || 50) / 100));

    let advancePaymentStatus = 'PENDING';
    if (newReceived >= totalBill || (required > 0 && newReceived >= required)) {
      advancePaymentStatus = 'FULLY_RECEIVED';
    } else if (newReceived > 0) {
      advancePaymentStatus = 'PARTIAL';
    }

    const paymentDate = paymentData.paymentDate ? new Date(paymentData.paymentDate) : new Date();
    const referenceNumber = paymentData.referenceNumber || `ADV-${Date.now().toString().slice(-6)}`;
    const paymentMode = paymentData.paymentMode || 'NEFT_RTGS';

    // Update PI advance fields
    const updatedPi = await prisma.proformaInvoice.update({
      where: { id },
      data: {
        advanceReceivedAmount: newReceived,
        advancePaymentStatus,
        advancePaymentDate: paymentDate,
        advancePaymentReference: referenceNumber,
        advancePaymentMode: paymentMode,
        statusHistory: {
          create: {
            fromStatus: pi.status,
            toStatus: pi.status,
            changedById: userId,
            comment: `Advance payment of ₹${amount.toLocaleString('en-IN')} recorded (${advancePaymentStatus}). Ref: ${referenceNumber}, Mode: ${paymentMode}. Notes: ${paymentData.notes || 'None'}`,
          },
        },
      },
      include: {
        customer: true,
        parties: true,
        items: true,
      },
    });

    // Also create formal Payment and PaymentAllocation records
    try {
      const pMethod = (['NEFT_RTGS', 'IMPS', 'UPI', 'CHEQUE', 'CASH', 'CARD'].includes(paymentMode)
        ? paymentMode
        : 'NEFT_RTGS') as any;

      await prisma.payment.create({
        data: {
          companyProfileId: pi.companyProfileId,
          partyId: pi.customerId,
          paymentType: 'ADVANCE',
          paymentMethod: pMethod,
          referenceNumber,
          paymentDate,
          amount,
          unallocatedAmount: 0,
          currency: pi.currency || 'INR',
          notes: paymentData.notes || `Advance payment for Proforma Invoice ${pi.piNumber}`,
          status: 'CONFIRMED',
          allocations: {
            create: {
              documentType: 'PI',
              documentId: pi.id,
              proformaInvoiceId: pi.id,
              allocatedAmount: amount,
            },
          },
        },
      });

      // Update receivable balance if exists
      const receivable = await prisma.receivableEntry.findFirst({
        where: { proformaInvoiceId: pi.id },
      });
      if (receivable) {
        const newPaid = Number(receivable.paidAmount) + amount;
        const total = Number(receivable.totalAmount);
        await prisma.receivableEntry.update({
          where: { id: receivable.id },
          data: {
            paidAmount: newPaid,
            balanceAmount: Math.max(0, total - newPaid),
            status: newPaid >= total ? 'PAID' : 'PARTIALLY_PAID',
          },
        });
      }
    } catch (payErr) {
      console.warn('Could not record linked payment entry (non-fatal):', payErr);
    }

    if (userId) {
      await auditService.logMutation({
        userId,
        action: 'UPDATE',
        module: 'Sales',
        entityType: 'ProformaInvoice',
        entityId: id,
        newData: { advanceReceivedAmount: newReceived, advancePaymentStatus, referenceNumber },
      }).catch(() => {});
    }

    return updatedPi;
  },

  /**
   * Synchronizes a Proforma Invoice's advanceReceivedAmount and advancePaymentStatus
   * with the sum of its allocated payments and cash deduction.
   */
  async syncAdvanceStatus(piId: string) {
    const pi = await prisma.proformaInvoice.findUnique({
      where: { id: piId },
      include: {
        paymentAllocations: {
          include: { payment: true },
        },
      },
    });
    if (!pi) return null;

    const rawBasic = Number(pi.subtotal || 0) + Number(pi.freightAmount || 0) + Number(pi.installationCharge || 0);
    const taxable = Number(pi.taxableAmount || 0);
    const cashDeductionFromTax = Math.max(0, Math.round((rawBasic - taxable) * 100) / 100);
    const cashFromAdvance = (pi.advancePaymentMode === 'CASH' && Number(pi.advanceReceivedAmount || 0) > 0)
      ? Number(pi.advanceReceivedAmount)
      : 0;
    const cashPaymentAmount = cashDeductionFromTax > 0 ? cashDeductionFromTax : cashFromAdvance;
    const totalBill = (pi.advancePaymentMode === 'CASH' && cashPaymentAmount > 0)
      ? Math.round((Number(pi.grandTotal || 0) + cashPaymentAmount) * 100) / 100
      : Number(pi.grandTotal || 0);

    const totalAllocated = (pi.paymentAllocations || []).reduce(
      (sum: number, a: any) => sum + Number(a.allocatedAmount || (a.payment?.amount && a.documentType === 'PI' ? a.payment.amount : 0) || 0),
      0
    );

    const effectiveReceived = Math.max(totalAllocated, Number(pi.advanceReceivedAmount || 0));
    const advPercentage = Number(pi.advancePercentage) || 50;
    const required = Number(pi.advanceRequiredAmount) || (totalBill * (advPercentage / 100));

    const newStatus = (effectiveReceived >= totalBill || (required > 0 && effectiveReceived >= required))
      ? 'FULLY_RECEIVED'
      : effectiveReceived > 0
      ? 'PARTIAL'
      : 'PENDING';

    const latestPayment = pi.paymentAllocations
      ?.filter((a: any) => a.payment)
      ?.sort((a: any, b: any) => new Date(b.payment.paymentDate || b.createdAt).getTime() - new Date(a.payment.paymentDate || a.createdAt).getTime())[0]?.payment;

    const updated = await prisma.proformaInvoice.update({
      where: { id: piId },
      data: {
        advanceReceivedAmount: effectiveReceived,
        advancePaymentStatus: newStatus,
        ...(latestPayment ? {
          advancePaymentDate: latestPayment.paymentDate ? new Date(latestPayment.paymentDate) : undefined,
          advancePaymentReference: latestPayment.referenceNumber || undefined,
          advancePaymentMode: latestPayment.paymentMethod || undefined,
        } : {}),
      },
    });

    return updated;
  },

  /**
   * Converts a Proforma Invoice to a formal Sales Order once advance terms are met.
   */
  async convertToOrder(id: string, userId?: string) {
    const pi = await this.getById(id);

    if (pi.convertedOrderId) {
      const existingOrder = await prisma.salesOrder.findUnique({
        where: { id: pi.convertedOrderId },
      });
      if (existingOrder) {
        return existingOrder;
      }
    }

    // Call order service to create Order from this Proforma Invoice
    const order = await ordersService.createFromProforma(pi, userId);

    // Update PI with convertedOrderId
    await prisma.proformaInvoice.update({
      where: { id },
      data: {
        convertedOrderId: order.id,
        statusHistory: {
          create: {
            fromStatus: pi.status,
            toStatus: pi.status,
            changedById: userId,
            comment: `Converted to Sales Order ${order.orderNumber}. Originating PI: ${pi.piNumber}`,
          },
        },
      },
    });

    return order;
  },

  async getFollowups(id: string) {
    return prisma.paymentFollowup.findMany({
      where: { proformaInvoiceId: id },
      include: {
        logs: { orderBy: { createdAt: 'desc' } },
        assignedUser: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  },

  async addFollowup(id: string, data: any, userId?: string) {
    const pi = await this.getById(id);
    const balance = Math.max(0, Number(pi.grandTotal) - Number(pi.advanceReceivedAmount));

    const followup = await prisma.paymentFollowup.create({
      data: {
        customerId: pi.customerId,
        proformaInvoiceId: id,
        outstandingAmount: balance,
        dueDate: data.dueDate ? new Date(data.dueDate) : undefined,
        followupStatus: data.followupStatus || 'PENDING',
        priority: data.priority || 'MEDIUM',
        assignedUserId: userId || null,
        nextFollowupDate: data.nextFollowupDate ? new Date(data.nextFollowupDate) : undefined,
        promisedPaymentDate: data.promisedPaymentDate ? new Date(data.promisedPaymentDate) : undefined,
        promisedAmount: data.promisedAmount ? Number(data.promisedAmount) : undefined,
        notes: data.discussionNotes || data.notes || '',
        communicationChannel: data.communicationChannel || 'PHONE',
        logs: {
          create: {
            notes: data.discussionNotes || data.notes || 'Follow-up touchpoint recorded',
            response: data.response || `Channel: ${data.communicationChannel || 'PHONE'}, Status: ${data.followupStatus || 'PENDING'}`,
            userId: userId || null,
          },
        },
      },
      include: {
        logs: true,
        assignedUser: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    });

    if (userId) {
      await auditService.logMutation({
        userId,
        action: 'CREATE',
        module: 'Sales',
        entityType: 'ProformaInvoiceFollowup',
        entityId: followup.id,
        newData: { channel: data.communicationChannel, notes: data.notes },
      }).catch(() => {});
    }

    return followup;
  },
};
