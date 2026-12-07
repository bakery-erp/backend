import { prisma } from '../../lib/prisma.js';
import { Role } from '@prisma/client';
import { utcDayRangeInclusive } from '../../lib/businessDate.js';
import { parsePagination, buildPaginatedResponse } from '../../lib/pagination.js';
import type { ServiceResponse, ServiceResult } from '../../types/service-response.js';
import { notificationsService } from '../notifications/notifications.service.js';

import { decimalToNum } from '../../lib/decimal.js';

export class SupplierDeliveriesService {
  async getSupplierDeliveries(params: {
    supplierId?: string;
    branchId?: string;
    isPaid?: string;
    paymentStatus?: string;
    dateYmd?: string;
    sessionId?: string;
    page?: number;
    limit?: number;
  }): ServiceResult {
    const { supplierId, branchId, isPaid, paymentStatus, dateYmd, sessionId, page, limit } = params;
    const where: any = {};
    if (supplierId) where.supplierId = supplierId;
    if (branchId) where.supplier = { branchId };
    if (sessionId) where.sessionId = sessionId;
    if (paymentStatus && paymentStatus !== 'ALL') {
      if (paymentStatus === 'UNPAID' || paymentStatus === 'PENDING') {
        where.paymentStatus = { in: ['PENDING', 'PARTIAL'] };
      } else {
        where.paymentStatus = paymentStatus;
      }
    } else if (isPaid !== undefined) {
      where.isPaid = isPaid === 'true';
    }

    if (dateYmd) {
      const range = utcDayRangeInclusive(dateYmd);
      if (range) {
        where.createdAt = { gte: range.start, lte: range.end };
      }
    }

    const findArgs: any = {
      where,
      include: {
        supplier: true,
        product: true,
        payments: {
          orderBy: { createdAt: 'desc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    };

    if (page != null && limit != null) {
      findArgs.skip = (page - 1) * limit;
      findArgs.take = limit;
    } else if (limit) {
      findArgs.take = limit;
    } else {
      findArgs.take = 50;
    }

    const [total, allDeliveriesForStats, list] = await Promise.all([
      prisma.supplierDelivery.count({ where }),
      prisma.supplierDelivery.findMany({
        where,
        select: {
          unitBuyPrice: true,
          quantityReceived: true,
          returnedQuantity: true,
          paidAmount: true,
          isPaid: true,
          paymentStatus: true,
        },
      }),
      prisma.supplierDelivery.findMany(findArgs),
    ]);

    let totalAmount = 0;
    let totalPaidAmount = 0;

    for (const d of allDeliveriesForStats) {
      const netQty = Math.max(0, d.quantityReceived - (d.returnedQuantity || 0));
      const cost = Number((netQty * decimalToNum(d.unitBuyPrice)).toFixed(2));
      const paid = Number(decimalToNum(d.paidAmount || 0).toFixed(2));
      totalAmount += cost;
      totalPaidAmount += Math.min(cost, paid);
    }

    const totalUnpaidAmount = Math.max(0, totalAmount - totalPaidAmount);

    const stats = {
      totalDeliveries: total,
      totalAmount,
      totalPaidAmount,
      totalUnpaidAmount,
    };

    if (page != null && limit != null) {
      return {
        data: {
          ...buildPaginatedResponse(list, total, page, limit),
          stats,
        },
      };
    }

    return { data: list };
  }

  async getSupplierDeliveryById(id: string): ServiceResult {
    const delivery = await prisma.supplierDelivery.findUnique({
      where: { id },
      include: {
        supplier: true,
        product: true,
        payments: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    if (!delivery) {
      return { error: 'Delivery not found', status: 404 };
    }
    return { data: delivery };
  }

  async createSupplierDelivery(body: Record<string, unknown>, userId: string): ServiceResult {
    const { supplierId, isPaid, sessionId, items, paymentSource, amountPaidNow, notes, dailyCashAmount, ownerAmount } = body;
    const isBoth = paymentSource === 'BOTH';
    const dcAmt = Number(dailyCashAmount) || 0;
    const owAmt = Number(ownerAmount) || 0;
    const finalPaymentSource = (paymentSource === 'OWNER' ? 'OWNER' : (isBoth && dcAmt <= 0 ? 'OWNER' : 'DAILY_CASH')) as any;

    if (!supplierId) {
      return { error: 'supplierId is required', status: 400 };
    }

    let targetSessionId = typeof sessionId === 'string' ? sessionId : undefined;
    const supp = await prisma.supplier.findUnique({ where: { id: supplierId as string } });
    const targetBranchId = (body.branchId as string) || supp?.branchId || null;

    if (!targetSessionId && supp?.branchId) {
      const activeSess = await prisma.dailySession.findFirst({
        where: { branchId: supp.branchId, status: { in: ['OPEN', 'PAUSED'] } },
      });
      if (activeSess) targetSessionId = activeSess.id;
    }

    // Handle Multi-Item creation
    if (Array.isArray(items) && items.length > 0) {
      const validItems = items.filter((i) => i.productId && Number(i.quantityReceived) > 0);
      if (validItems.length === 0) {
        return { error: 'At least one valid item is required', status: 400 };
      }

      // Calculate total cost of entire batch
      let totalBatchCost = 0;
      for (const item of validItems) {
        const qty = typeof item.quantityReceived === 'number' ? item.quantityReceived : parseInt(String(item.quantityReceived), 10);
        const retQty = item.returnedQuantity != null ? parseInt(String(item.returnedQuantity), 10) : 0;
        const netQty = Math.max(0, qty - retQty);
        totalBatchCost += netQty * decimalToNum(item.unitBuyPrice || 0);
      }

      // Determine batch payment allocation proportionally across items
      const totalBatchPayment = amountPaidNow != null 
        ? Math.min(totalBatchCost, Math.max(0, decimalToNum(amountPaidNow))) 
        : (isPaid ? totalBatchCost : 0);
      let allocatedBatchPayment = 0;

      const createdDeliveries = await prisma.$transaction(async (tx) => {
        const results = [];
        for (let idx = 0; idx < validItems.length; idx++) {
          const item = validItems[idx];
          const isLastItem = idx === validItems.length - 1;
          const { productId, quantityReceived, unitBuyPrice, unitSellPrice, returnedQuantity, notes: itemNotes } = item;

          let sellPrice = unitSellPrice != null ? decimalToNum(unitSellPrice) : 0;
          if (!sellPrice && productId) {
            const p = await tx.product.findUnique({ where: { id: productId } });
            if (p) sellPrice = Number(p.basePrice);
          }

          const itemSource = (item.paymentSource === 'OWNER' || finalPaymentSource === 'OWNER') ? 'OWNER' : 'DAILY_CASH';
          const qty = typeof quantityReceived === 'number' ? quantityReceived : parseInt(String(quantityReceived), 10);
          const retQty = returnedQuantity != null ? parseInt(String(returnedQuantity), 10) : 0;
          const netQty = Math.max(0, qty - retQty);
          const itemCost = Number((netQty * decimalToNum(unitBuyPrice || 0)).toFixed(2));

          let itemPaid = 0;
          if (item.paidAmount != null) {
            itemPaid = Math.min(itemCost, Math.max(0, decimalToNum(item.paidAmount)));
          } else if (totalBatchCost > 0 && totalBatchPayment > 0) {
            if (isLastItem) {
              itemPaid = Math.max(0, Math.min(itemCost, Number((totalBatchPayment - allocatedBatchPayment).toFixed(2))));
            } else {
              itemPaid = Math.min(itemCost, Number(((itemCost / totalBatchCost) * totalBatchPayment).toFixed(2)));
              allocatedBatchPayment += itemPaid;
            }
          }

          const isFullySettled = itemCost > 0 && itemPaid >= itemCost - 0.001;
          const itemStatus: 'PENDING' | 'PARTIAL' | 'PAID' = isFullySettled 
            ? 'PAID' 
            : itemPaid > 0 
            ? 'PARTIAL' 
            : 'PENDING';
          const itemIsPaid = isFullySettled;

          const del = await tx.supplierDelivery.create({
            data: {
              supplierId: supplierId as string,
              productId: productId as string,
              sessionId: targetSessionId || null,
              quantityReceived: qty,
              returnedQuantity: retQty,
              unitBuyPrice: decimalToNum(unitBuyPrice || 0),
              unitSellPrice: sellPrice,
              paidAmount: itemPaid,
              paymentStatus: itemStatus,
              isPaid: itemIsPaid,
              paymentSource: itemSource as any,
              notes: (itemNotes || notes || null) as string | null,
            },
            include: {
              supplier: true,
              product: true,
              payments: true,
            },
          });

          if (itemPaid > 0) {
            await tx.supplierDeliveryPayment.create({
              data: {
                deliveryId: del.id,
                amount: itemPaid,
                paymentSource: itemSource as any,
                notes: 'Initial payment upon delivery receipt',
              },
            });
          }

          results.push(del);
        }
        return results;
      });

      // Notification
      try {
        const unpaidList = createdDeliveries.filter((d) => !d.isPaid);
        if (unpaidList.length > 0) {
          const supplierName = unpaidList[0]?.supplier?.name || 'Supplier';
          const totalUnpaid = unpaidList.reduce((acc, d) => {
            const net = Math.max(0, d.quantityReceived - d.returnedQuantity);
            return acc + Math.max(0, net * Number(d.unitBuyPrice) - Number(d.paidAmount));
          }, 0);

          notificationsService.notifyAdminsAndOwners(
            targetBranchId,
            'UNPAID_DELIVERY',
            'notifications.unpaidDeliveryTitle',
            'notifications.unpaidDeliveryBody',
            {
              supplierName,
              totalAmount: totalUnpaid,
              count: unpaidList.length,
            },
            '/suppliers'
          ).catch((err) => console.error('[Notification] unpaid delivery error:', err));
        }
      } catch (err) {
        console.error('[Notification] unpaid delivery error:', err);
      }

      return { data: createdDeliveries };
    }

    // Single item creation
    const { productId, quantityReceived, unitBuyPrice, unitSellPrice, returnedQuantity } = body;
    if (!productId || quantityReceived == null || unitBuyPrice == null) {
      return { error: 'supplierId, productId, quantityReceived, unitBuyPrice required', status: 400 };
    }

    let sellPrice = unitSellPrice != null ? decimalToNum(unitSellPrice) : 0;
    if (!sellPrice && productId) {
      const p = await prisma.product.findUnique({ where: { id: productId as string } });
      if (p) sellPrice = Number(p.basePrice);
    }

    const qty = typeof quantityReceived === 'number' ? quantityReceived : parseInt(String(quantityReceived), 10);
    const retQty = returnedQuantity != null ? parseInt(String(returnedQuantity), 10) : 0;
    const netQty = Math.max(0, qty - retQty);
    const itemCost = netQty * decimalToNum(unitBuyPrice);

    let itemPaid = 0;
    if (amountPaidNow != null || body.paidAmount != null) {
      itemPaid = Math.min(itemCost, Math.max(0, decimalToNum(amountPaidNow ?? body.paidAmount)));
    } else if (isPaid) {
      itemPaid = itemCost;
    }

    const isFullySettled = itemCost > 0 && itemPaid >= itemCost - 0.001;
    const itemStatus: 'PENDING' | 'PARTIAL' | 'PAID' = isFullySettled 
      ? 'PAID' 
      : itemPaid > 0 
      ? 'PARTIAL' 
      : 'PENDING';
    const itemIsPaid = isFullySettled;

    const delivery = await prisma.$transaction(async (tx) => {
      const del = await tx.supplierDelivery.create({
        data: {
          supplierId: supplierId as string,
          productId: productId as string,
          sessionId: targetSessionId || null,
          quantityReceived: qty,
          returnedQuantity: retQty,
          unitBuyPrice: decimalToNum(unitBuyPrice),
          unitSellPrice: sellPrice,
          paidAmount: itemPaid,
          paymentStatus: itemStatus,
          isPaid: itemIsPaid,
          paymentSource: finalPaymentSource,
          notes: (notes || null) as string | null,
        },
        include: { supplier: true, product: true, payments: true },
      });

      if (itemPaid > 0) {
        await tx.supplierDeliveryPayment.create({
          data: {
            deliveryId: del.id,
            amount: itemPaid,
            paymentSource: finalPaymentSource,
            notes: 'Initial payment upon delivery receipt',
          },
        });
      }
      return del;
    });

    if (!delivery.isPaid) {
      notificationsService.notifyAdminsAndOwners(
        targetBranchId,
        'UNPAID_DELIVERY',
        'notifications.unpaidDeliveryTitle',
        'notifications.unpaidDeliveryBody',
        {
          supplierName: delivery.supplier?.name || 'Supplier',
          productName: delivery.product?.name || 'Product',
          totalAmount: Math.max(0, itemCost - itemPaid),
        },
        '/suppliers'
      ).catch((err) => console.error('[Notification] unpaid delivery error:', err));
    }

    return { data: delivery };
  }

  async updateSupplierDelivery(
    id: string,
    body: {
      productId?: string;
      quantityReceived?: number;
      returnedQuantity?: number;
      unitBuyPrice?: number;
      unitSellPrice?: number;
      paidAmount?: number;
      paymentSource?: string;
      isPaid?: boolean;
      paymentStatus?: 'PENDING' | 'PARTIAL' | 'PAID';
      notes?: string;
    }
  ): ServiceResult {
    const existing = await prisma.supplierDelivery.findUnique({ where: { id } });
    if (!existing) {
      return { error: 'Delivery not found', status: 404 };
    }

    const qty = body.quantityReceived !== undefined ? body.quantityReceived : existing.quantityReceived;
    const retQty = body.returnedQuantity !== undefined ? body.returnedQuantity : existing.returnedQuantity;
    const netQty = Math.max(0, qty - retQty);
    const buyPrice = body.unitBuyPrice !== undefined ? decimalToNum(body.unitBuyPrice) : decimalToNum(existing.unitBuyPrice);
    const totalCost = netQty * buyPrice;

    let finalPaidAmount = decimalToNum(existing.paidAmount);
    if (body.paidAmount !== undefined) {
      finalPaidAmount = Math.min(totalCost, Math.max(0, decimalToNum(body.paidAmount)));
    } else if (body.isPaid !== undefined) {
      finalPaidAmount = body.isPaid ? totalCost : 0;
    }

    const isFullySettled = totalCost > 0 && finalPaidAmount >= totalCost - 0.001;
    const finalStatus: 'PENDING' | 'PARTIAL' | 'PAID' = isFullySettled
      ? 'PAID'
      : finalPaidAmount > 0
      ? 'PARTIAL'
      : 'PENDING';
    const finalIsPaid = isFullySettled;

    const delivery = await prisma.supplierDelivery.update({
      where: { id },
      data: {
        ...(body.productId !== undefined && { productId: body.productId }),
        ...(body.quantityReceived !== undefined && { quantityReceived: qty }),
        ...(body.returnedQuantity !== undefined && { returnedQuantity: retQty }),
        ...(body.unitBuyPrice !== undefined && { unitBuyPrice: buyPrice }),
        ...(body.unitSellPrice !== undefined && { unitSellPrice: decimalToNum(body.unitSellPrice) }),
        paidAmount: finalPaidAmount,
        paymentStatus: finalStatus,
        isPaid: finalIsPaid,
        ...(body.paymentSource !== undefined && { paymentSource: body.paymentSource as any }),
        ...(body.notes !== undefined && { notes: body.notes }),
      },
      include: {
        supplier: true,
        product: true,
        session: true,
        payments: { orderBy: { createdAt: 'desc' } },
      },
    });

    if (body.returnedQuantity !== undefined && body.returnedQuantity > 0) {
      notificationsService.notifyAdminsAndOwners(
        delivery.session?.branchId,
        'DELIVERY_RETURN',
        'notifications.deliveryReturnTitle',
        'notifications.deliveryReturnBody',
        {
          supplierName: delivery.supplier?.name || 'Supplier',
          productName: delivery.product?.name || 'Product',
          returnedQuantity: body.returnedQuantity,
        },
        '/suppliers'
      ).catch((err) => console.error('[Notification] delivery return error:', err));
    }

    return { data: delivery };
  }

  async recordDeliveryPayment(
    deliveryId: string,
    body: {
      amount: number;
      paymentSource?: string;
      notes?: string;
    }
  ): ServiceResult {
    const paymentAmount = decimalToNum(body.amount);
    if (paymentAmount <= 0) {
      return { error: 'Payment amount must be greater than 0', status: 400 };
    }

    const delivery = await prisma.supplierDelivery.findUnique({
      where: { id: deliveryId },
      include: { supplier: true, product: true },
    });
    if (!delivery) {
      return { error: 'Delivery not found', status: 404 };
    }

    const netQty = Math.max(0, delivery.quantityReceived - delivery.returnedQuantity);
    const totalCost = Number((netQty * decimalToNum(delivery.unitBuyPrice)).toFixed(2));
    const currentPaid = Number(decimalToNum(delivery.paidAmount || 0).toFixed(2));
    const remainingBalance = Math.max(0, Number((totalCost - currentPaid).toFixed(2)));

    if (remainingBalance <= 0.001) {
      return { error: 'Delivery is already fully paid', status: 400 };
    }

    const actualPayAmount = Math.min(remainingBalance, paymentAmount);
    const newPaidAmount = Number((currentPaid + actualPayAmount).toFixed(2));
    const isNowPaid = totalCost > 0 && newPaidAmount >= totalCost - 0.001;
    const newStatus: 'PENDING' | 'PARTIAL' | 'PAID' = isNowPaid ? 'PAID' : (newPaidAmount > 0 ? 'PARTIAL' : 'PENDING');
    const paySource = (body.paymentSource === 'OWNER' ? 'OWNER' : 'DAILY_CASH') as any;
    const isBoth = body.paymentSource === 'BOTH';
    const dcAmt = Math.max(0, Number((body as any).dailyCashAmount) || 0);
    const owAmt = Math.max(0, Number((body as any).ownerAmount) || 0);

    const result = await prisma.$transaction(async (tx) => {
      if (isBoth && (dcAmt > 0 || owAmt > 0)) {
        if (dcAmt > 0) {
          await tx.supplierDeliveryPayment.create({
            data: {
              deliveryId,
              amount: Math.min(actualPayAmount, dcAmt),
              paymentSource: 'DAILY_CASH',
              notes: body.notes?.trim() ? `${body.notes.trim()} (Daily Cash split)` : 'Split payment (Daily Cash)',
            },
          });
        }
        if (owAmt > 0) {
          await tx.supplierDeliveryPayment.create({
            data: {
              deliveryId,
              amount: Math.min(actualPayAmount, owAmt),
              paymentSource: 'OWNER',
              notes: body.notes?.trim() ? `${body.notes.trim()} (Owner split)` : 'Split payment (Owner)',
            },
          });
        }
      } else {
        await tx.supplierDeliveryPayment.create({
          data: {
            deliveryId,
            amount: actualPayAmount,
            paymentSource: paySource,
            notes: body.notes?.trim() || null,
          },
        });
      }

      return tx.supplierDelivery.update({
        where: { id: deliveryId },
        data: {
          paidAmount: newPaidAmount,
          paymentStatus: newStatus,
          isPaid: isNowPaid,
        },
        include: {
          supplier: true,
          product: true,
          payments: { orderBy: { createdAt: 'desc' } },
        },
      });
    });

    return { data: result };
  }

  async deleteSupplierDelivery(id: string, userId: string): ServiceResult {
    const delivery = await prisma.supplierDelivery.findUnique({
      where: { id },
    });
    if (!delivery) {
      return { error: 'Delivery not found', status: 404 };
    }

    await prisma.supplierDelivery.delete({ where: { id } });
    return { data: undefined };
  }
}

