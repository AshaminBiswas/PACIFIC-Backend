import { prisma } from '../../config/database';
import { memoryCache } from '../../utils/cache';

export const dashboardService = {
  async getStats() {
    return memoryCache.coalesce('dashboard:stats', async () => {
      const [
        totalProducts,
        totalLeads,
        newLeads,
        totalQuotations,
        totalSalesQuotations,
        totalProformaInvoices,
        pendingQuotations,
        totalProjects,
        activeProjects,
        totalInvoices,
        paidInvoices,
        configuratorDesigns,
        totalCustomers,
      ] = await Promise.all([
        prisma.product.count({ where: { isActive: true } }),
        prisma.lead.count(),
        prisma.lead.count({ where: { status: 'NEW' } }),
        prisma.quotation.count(),
        prisma.salesQuotation.count(),
        prisma.proformaInvoice.count(),
        prisma.quotation.count({ where: { status: { in: ['DRAFT', 'SENT'] } } }),
        prisma.commercialProject.count(),
        prisma.commercialProject.count({ where: { status: { in: ['IN_PROGRESS', 'INSTALLATION'] } } }),
        prisma.invoice.count(),
        prisma.invoice.count({ where: { status: 'PAID' } }),
        prisma.configuratorDesign.count(),
        prisma.businessParty.count({ where: { partyType: { in: ['CUSTOMER', 'BOTH'] } } }),
      ]);

      const [
        websiteProductsRes,
        blogsRes,
        solutionsRes,
        heroImagesRes,
        pageBannersRes,
        catalogsRes,
        testimonialsRes,
        faqsRes,
        visitorLeadsRes,
      ] = await Promise.allSettled([
        prisma.websiteProduct.count(),
        prisma.blog.count(),
        prisma.solution.count(),
        prisma.heroImage.count(),
        prisma.pageBanner.count(),
        prisma.catalog.count(),
        prisma.testimonial.count(),
        prisma.faq.count(),
        prisma.visitorLead.count(),
      ]);

      const settledCount = (res: PromiseSettledResult<number>) =>
        res.status === 'fulfilled' ? res.value : 0;

      // Revenue summary
      const revenueData = await prisma.invoice.aggregate({
        where: { status: 'PAID' },
        _sum: { totalAmount: true },
      });
      const pendingRevenueData = await prisma.invoice.aggregate({
        where: { status: { in: ['SENT', 'VIEWED', 'PARTIALLY_PAID', 'OVERDUE'] } },
        _sum: { totalAmount: true },
      });

      // Recent leads
      const recentLeads = await prisma.lead.findMany({
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, firstName: true, lastName: true, email: true, status: true, source: true, createdAt: true },
      });

      // Recent configurator designs
      const recentDesigns = await prisma.configuratorDesign.findMany({
        orderBy: { createdAt: 'desc' },
        take: 5,
        include: { lead: { select: { id: true, firstName: true, lastName: true, email: true } } },
      });

      return {
        overview: {
          totalProducts,
          totalLeads,
          newLeads,
          totalQuotations,
          totalSalesQuotations,
          totalProformaInvoices,
          pendingQuotations,
          totalProjects,
          activeProjects,
          totalInvoices,
          paidInvoices,
          configuratorDesigns,
          totalCustomers,
        },
        cmsCounts: {
          products: settledCount(websiteProductsRes),
          blogs: settledCount(blogsRes),
          solutions: settledCount(solutionsRes),
          hero_images: settledCount(heroImagesRes),
          page_banners: settledCount(pageBannersRes),
          catalogs: settledCount(catalogsRes),
          contact_queries: totalLeads,
          feedback: settledCount(testimonialsRes),
          faqs: settledCount(faqsRes),
          leads: settledCount(visitorLeadsRes),
        },
        revenue: {
          paid: Number(revenueData._sum.totalAmount || 0),
          pending: Number(pendingRevenueData._sum.totalAmount || 0),
        },
        recentLeads,
        recentDesigns,
      };
    }, 60); // 60s TTL with request coalescing
  },

  invalidateStatsCache() {
    memoryCache.invalidate('dashboard:');
  },
};
