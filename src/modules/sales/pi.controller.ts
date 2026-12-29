import { Request, Response, NextFunction } from 'express';
import { piService } from './pi.service';
import { AuthRequest } from '../../middleware/auth.middleware';
import { documentRevisionService } from '../docs/documentRevision.service';

export const piController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await piService.list({
        page: Number(req.query.page) || 1,
        limit: Number(req.query.limit) || 20,
        status: req.query.status as string,
        customerId: req.query.customerId as string,
        search: req.query.search as string,
        branch: req.query.branch as string,
        sortBy: req.query.sortBy as string,
        sortOrder: req.query.sortOrder as 'asc' | 'desc',
        fromDate: req.query.fromDate as string,
        toDate: req.query.toDate as string,
      });
      res.json({ success: true, data });
    } catch (err) {
      next(err);
    }
  },

  async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await piService.getById(req.params.id);
      res.json({ success: true, data });
    } catch (err) {
      next(err);
    }
  },

  async create(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const data = await piService.create(req.body, req.user?.id);
      res.status(201).json({ success: true, data });
    } catch (err) {
      next(err);
    }
  },

  async issue(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const data = await piService.issue(req.params.id, req.user!.id);
      res.json({ success: true, data, message: 'Proforma Invoice issued successfully' });
    } catch (err) {
      next(err);
    }
  },

  async duplicate(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const data = await piService.duplicate(req.params.id, req.user!.id);
      res.status(201).json({ success: true, data, message: 'Proforma Invoice duplicated as new draft' });
    } catch (err) {
      next(err);
    }
  },

  async cancel(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const data = await piService.cancel(req.params.id, req.body.reason, req.user!.id);
      res.json({ success: true, data, message: 'Proforma Invoice cancelled' });
    } catch (err) {
      next(err);
    }
  },

  async update(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const data = await piService.update(req.params.id, req.body, req.user?.id);
      res.json({ success: true, data, message: 'Proforma Invoice updated successfully' });
    } catch (err: any) {
      console.error('[piController.update] Failed to update PI ' + req.params?.id + ':', err?.message || err);
      next(err);
    }
  },

  async delete(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const data = await piService.delete(req.params.id, req.user?.id);
      res.json({ success: true, data, message: 'Proforma Invoice deleted successfully' });
    } catch (err) {
      next(err);
    }
  },

  async getPdfHtml(req: Request, res: Response, next: NextFunction) {
    try {
      const pi = await piService.getById(req.params.id);
      const billToParty = pi.parties?.find((p) => p.partyRole === 'BILL_TO');
      const billingName = (billToParty?.partyName || pi.customer?.legalName || 'Customer')
        .trim()
        .replace(/[/\\?%*:|"<>]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      const cleanPiNumber = (pi.piNumber || 'PI')
        .trim()
        .replace(/[/\\?%*:|"<>]/g, '')
        .trim();
      const filename = `${billingName}_${cleanPiNumber}.pdf`;

      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');

      const wantsBinaryPdf = req.query.download === 'true' || req.query.dl === '1' || req.query.format === 'pdf';
      if (wantsBinaryPdf) {
        try {
          const { buffer } = await documentRevisionService.getPiRevisionPdfBuffer(pi.id, pi.revisionNumber || 1);
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
          res.setHeader('Content-Length', buffer.length);
          res.send(buffer);
          return;
        } catch (cachedPdfErr) {
          console.warn('[PI Controller] Cached/pre-generated PDF fetch failed, falling back to direct render:', cachedPdfErr);
        }

        try {
          const html = await piService.getPdfHtml(req.params.id);
          const { htmlToPdfBuffer } = await import('../../utils/htmlToPdf');
          const buffer = await htmlToPdfBuffer(html);
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
          res.setHeader('Content-Length', buffer.length);
          res.send(buffer);
          return;
        } catch (pdfErr) {
          console.warn('[PI Controller] Direct puppeteer PDF rendering failed, falling back to printable HTML view:', pdfErr);
        }
      }

      const html = await piService.getPdfHtml(req.params.id);
      res.setHeader('Content-Type', 'text/html');
      res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
      res.send(html);
    } catch (err) {
      next(err);
    }
  },

  async recordAdvancePayment(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const data = await piService.recordAdvancePayment(req.params.id, req.body, req.user?.id);
      res.json({ success: true, data, message: 'Advance payment recorded successfully' });
    } catch (err) {
      next(err);
    }
  },

  async convertToOrder(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const data = await piService.convertToOrder(req.params.id, req.user?.id);
      res.json({ success: true, data, message: 'Sales Order generated from Proforma Invoice' });
    } catch (err) {
      next(err);
    }
  },

  async getFollowups(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await piService.getFollowups(req.params.id);
      res.json({ success: true, data });
    } catch (err) {
      next(err);
    }
  },

  async addFollowup(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const data = await piService.addFollowup(req.params.id, req.body, req.user?.id);
      res.status(201).json({ success: true, data, message: 'Follow-up touchpoint recorded successfully' });
    } catch (err) {
      next(err);
    }
  },

  async getRevisions(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await documentRevisionService.getPiRevisions(req.params.id);
      res.json({ success: true, data });
    } catch (err) {
      next(err);
    }
  },

  async getRevision(req: Request, res: Response, next: NextFunction) {
    try {
      const revNum = parseInt(req.params.rev, 10);
      const data = await documentRevisionService.getPiRevision(req.params.id, revNum);
      res.json({ success: true, data });
    } catch (err) {
      next(err);
    }
  },

  async getRevisionPdf(req: Request, res: Response, next: NextFunction) {
    try {
      const revNum = parseInt(req.params.rev, 10);
      const { buffer, fileName } = await documentRevisionService.getPiRevisionPdfBuffer(req.params.id, revNum);
      const wantsDownload = req.query.download === 'true' || req.query.dl === '1';

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `${wantsDownload ? 'attachment' : 'inline'}; filename="${fileName}"`
      );
      res.send(buffer);
    } catch (err) {
      next(err);
    }
  },
};
