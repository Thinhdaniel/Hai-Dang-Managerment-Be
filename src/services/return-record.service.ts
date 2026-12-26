import { BadRequestError, NotFoundError } from '@/errors/customError';
import PurchaseOrder from '@/models/PurchaseOrder';
import ReturnRecord from '@/models/ReturnRecord';
import { returnRecordRepository } from '@/repositories/return-record.repository';
import { applyStockMovement, generateDocumentCode, getUserPlantId } from '@/services/material-workflow.helpers';
import { buildPaginatedResponse, getPagination } from '@/utils/pagination';
import customResponse from '@/utils/response';
import mongoose from 'mongoose';
import { NextFunction, Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';

import { lineValue, money, receivedQuantity, returnLineIndex, validQuantity } from './material-ledger';
import { stockQuantity } from './material-policy';

export const createReturnRecord = async (req: Request, res: Response, next: NextFunction) => {
    const { purchaseOrderId, items, note, returnedAt } = req.body;
    if (!Array.isArray(items) || !items.length || !mongoose.isValidObjectId(purchaseOrderId)) {
        throw new BadRequestError('Chọn đơn và ít nhất một dòng cần trả');
    }
    const at = returnedAt ? new Date(returnedAt) : new Date();
    if (!Number.isFinite(at.getTime())) throw new BadRequestError('Ngày trả không hợp lệ');
    const session = await mongoose.startSession();
    let returnCode = '';
    try {
        await session.withTransaction(async () => {
            // Serialize competing returns even for items without stock movements.
            const po = await PurchaseOrder.findOneAndUpdate(
                { _id: purchaseOrderId, isDeleted: { $ne: true } },
                { $inc: { returnRevision: 1 } }, { session, returnDocument: 'after' }
            ).lean();
            if (!po) throw new NotFoundError('Không tìm thấy đơn đặt hàng');
            if (po.status !== 'received') throw new BadRequestError('Chỉ trả hàng cho đơn đã nhận');
            const plantId = String(po.plantId || process.env.MAIN_PLANT_ID || '');
            if (!plantId || (req.role !== 'admin' && getUserPlantId(req) !== plantId)) {
                throw new BadRequestError('Chỉ trả hàng tại cơ sở đã nhập đơn này');
            }
            const previous = await ReturnRecord.find({ purchaseOrderId, isDeleted: { $ne: true } })
                .select('items requestId').session(session).lean();
            if (req.body.requestId && previous.some((r) => r.requestId === req.body.requestId)) {
                throw new BadRequestError('Phiếu trả đã được ghi nhận, vui lòng tải lại');
            }
            const remaining = po.items.map((item) => receivedQuantity(po, item));
            for (const record of previous) {
                for (const row of record.items) {
                    const index = returnLineIndex(po.items, row);
                    if (index < 0) throw new BadRequestError('Phiếu trả cũ chưa rõ dòng mua. Cần đối chiếu trước khi trả tiếp.');
                    remaining[index] = money(remaining[index] - row.quantityReturned);
                }
            }
            const builtItems = items.map((row: any) => {
                const index = returnLineIndex(po.items, row);
                if (index < 0) throw new BadRequestError('Vui lòng chọn đúng dòng trên đơn mua');
                const source = po.items[index];
                const qty = validQuantity(row.quantityReturned);
                if (qty > remaining[index]) throw new BadRequestError('Trả vượt số lượng còn lại: ' + source.materialName);
                remaining[index] = money(remaining[index] - qty);
                if ((row.unitPrice != null && Number(row.unitPrice) !== source.unitPrice) ||
                    (row.vatRate != null && Number(row.vatRate) !== source.vatRate)) {
                    throw new BadRequestError('Đơn giá hoặc VAT không khớp đơn gốc, vui lòng tải lại');
                }
                return {
                    sourceItemIndex: index, materialId: source.materialId, materialName: source.materialName,
                    unit: source.unit, supplierId: source.supplierId || po.supplierId,
                    supplierName: source.supplierName || po.supplierName, quantityReturned: qty,
                    unitPrice: source.unitPrice, vatRate: source.vatRate, reason: row.reason?.trim(),
                    refundAmount: money(qty * source.unitPrice), refundWithVat: lineValue(source, qty),
                };
            });
            returnCode = await generateDocumentCode({ model: ReturnRecord, field: 'returnCode', prefix: 'TH', session });
            const [record] = await ReturnRecord.create([{
                requestId: req.body.requestId, returnCode, purchaseOrderId: po._id, purchaseOrderCode: po.orderCode,
                supplierId: po.supplierId, supplierName: po.supplierName, plantId, items: builtItems,
                totalRefund: money(builtItems.reduce((s, i) => s + i.refundAmount, 0)),
                totalRefundWithVat: money(builtItems.reduce((s, i) => s + i.refundWithVat, 0)),
                returnedBy: req.userId, returnedAt: at, note: note?.trim(),
            }], { session });
            for (const item of builtItems) {
                const source = po.items[item.sourceItemIndex];
                if (!source.quantityInventoried && source.inventoryStatus === 'skipped') continue;
                if (!item.materialId || !(source.quantityInventoried >= receivedQuantity(po, source))) {
                    throw new BadRequestError('Cần đối chiếu nhập tồn trước khi trả: ' + item.materialName);
                }
                await applyStockMovement({
                    materialId: String(item.materialId), materialName: item.materialName || '',
                    plantId, quantity: -stockQuantity(source, item.quantityReturned), type: 'export', relatedId: String(record._id),
                    relatedType: 'supplier_return', performedBy: req.userId, note: 'Trả hàng NCC - ' + returnCode, session,
                });
            }
        });
    } finally {
        await session.endSession();
    }

    const created = await ReturnRecord.findOne({ returnCode }).lean();
    return res.status(StatusCodes.CREATED).json(
        customResponse({ data: created, message: 'Tạo phiếu trả hàng thành công', status: StatusCodes.CREATED, success: true })
    );
};

export const getReturnsByPurchaseOrder = async (req: Request, res: Response, next: NextFunction) => {
    const { purchaseOrderId } = req.params;
    const records = await returnRecordRepository.findMany({ purchaseOrderId, isDeleted: { $ne: true } });
    return res.status(StatusCodes.OK).json(
        customResponse({ data: records, message: 'Lấy danh sách phiếu trả hàng thành công', status: StatusCodes.OK, success: true })
    );
};

export const getAllReturnRecords = async (req: Request, res: Response, next: NextFunction) => {
    const { page, limit, skip } = getPagination(req.query as any);
    const filter: any = { isDeleted: { $ne: true } };
    if (req.query.purchaseOrderId) filter.purchaseOrderId = req.query.purchaseOrderId;
    if (req.query.supplierId) filter.supplierId = req.query.supplierId;

    const [records, total] = await Promise.all([
        returnRecordRepository.findMany(filter, { skip, limit }),
        returnRecordRepository.countDocuments(filter),
    ]);
    return res.status(StatusCodes.OK).json(
        customResponse({ data: buildPaginatedResponse(records, total, page, limit), message: 'OK', status: StatusCodes.OK, success: true })
    );
};
