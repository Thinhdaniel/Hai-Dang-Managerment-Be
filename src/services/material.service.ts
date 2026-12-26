import { USER_ROLE } from '@/constant/allowedRoles';
import { CAPEX_COST_TYPES } from '@/constant/materialCostType';
import { MATERIAL_CUSTODY_ASSIGNMENT_STATUS } from '@/constant/materialCustody';
import { BadRequestError, DuplicateError, NotFoundError } from '@/errors/customError';
import InventoryStock from '@/models/InventoryStock';
import Material from '@/models/Material';
import MaterialCustodyAssignment from '@/models/MaterialCustodyAssignment';
import Plant from '@/models/Plant';
import PurchaseOrder from '@/models/PurchaseOrder';
import ReturnRecord from '@/models/ReturnRecord';
import { issueDate, issuePeriodFilter, lineReceipts, lineValue, money, reportBound, reportPeriod, returnLineIndex } from './material-ledger';
import PurchaseRequest from '@/models/PurchaseRequest';
import ReusableMaterialStock from '@/models/ReusableMaterialStock';
import { materialRepository } from '@/repositories/material.repository';
import { issuePolicies, issuePolicyOf, normalizePolicy, sameUnit } from './material-policy';
import DistributionRecordModel from '@/models/DistributionRecord';
import StockMovement from '@/models/StockTransaction';
import { buildPlantScopeFilter, getUserPlantId, isManagerRole, toId } from '@/services/material-workflow.helpers';
import { buildPaginatedResponse, getPagination } from '@/utils/pagination';
import customResponse from '@/utils/response';
import { buildSearchRegex } from '@/utils/search';
import {
    serializeInventoryStock,
    serializeMaterial,
    serializePurchaseOrder,
    serializePurchaseRequest,
} from '@/utils/materialSerializers';
import mongoose from 'mongoose';
import { NextFunction, Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';

const ensureMaterialCodeAvailable = async (code?: string, excludeId?: string) => {
    const normalizedCode = code?.trim();

    if (!normalizedCode) {
        return;
    }

    const existingMaterial = await Material.findOne({
        code: normalizedCode,
        isDeleted: { $ne: true },
        ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    })
        .select('_id code')
        .lean();

    if (existingMaterial) {
        throw new DuplicateError('Ma vat tu da ton tai');
    }
};

const ensureMaterialCustodyCanBeDisabled = async (materialId: string) => {
    const [openAssignment, reusableStock] = await Promise.all([
        MaterialCustodyAssignment.exists({
            materialId,
            status: { $ne: MATERIAL_CUSTODY_ASSIGNMENT_STATUS.RESOLVED },
            isDeleted: { $ne: true },
        }),
        ReusableMaterialStock.exists({
            materialId,
            $or: [{ availableQuantity: { $gt: 0 } }, { repairQuantity: { $gt: 0 } }, { damagedQuantity: { $gt: 0 } }],
        }),
    ]);

    if (openAssignment || reusableStock) {
        throw new BadRequestError(
            'Vat tu van con dang duoc giu hoac nam trong kho tai su dung. Vui long xu ly het truoc khi tat theo doi hoac xoa vat tu'
        );
    }
};

const buildMaterialFilter = (query: Request['query']) => {
    const filter: Record<string, any> = { isDeleted: { $ne: true } };
    const regex = buildSearchRegex(query.search, { flexibleWhitespace: true });

    if (regex) {
        filter.$or = [{ name: regex }, { code: regex }];
    }

    if (query.category) {
        filter.category = query.category;
    }
    if (query.issuePolicy === 'recoverable') {
        filter.reuseTrackingMode = { $in: ['quantity', 'serialized'] };
    } else if (query.issuePolicy === 'replacement' || query.issuePolicy === 'consumable') {
        filter.reuseTrackingMode = { $nin: ['quantity', 'serialized'] };
        filter.issuePolicy = query.issuePolicy === 'replacement' ? 'replacement' : { $ne: 'replacement' };
    }

    if (query.isActive != null) {
        filter.isActive = String(query.isActive) === 'true';
    }

    return filter;
};

const getStockTotalsByMaterial = async (materialIds: string[], plantId?: string) => {
    if (!materialIds.length) {
        return new Map<string, number>();
    }

    const matchStage: Record<string, any> = {
        isDeleted: { $ne: true },
        materialId: { $in: materialIds.map((id) => new mongoose.Types.ObjectId(id)) },
    };

    if (plantId) {
        matchStage.plantId = new mongoose.Types.ObjectId(plantId);
    }

    const rows = await InventoryStock.aggregate<{ _id: any; totalCurrentStock: number }>([
        { $match: matchStage },
        {
            $group: {
                _id: '$materialId',
                totalCurrentStock: { $sum: '$currentStock' },
            },
        },
    ]);

    return new Map(rows.map((row) => [String(row._id), row.totalCurrentStock]));
};

const getLowStockMaterialsData = async (req: Request, category?: string) => {
    const plantId = isManagerRole(req.role)
        ? req.query.plantId
            ? String(req.query.plantId)
            : undefined
        : getUserPlantId(req);
    const materials = await materialRepository.findMany({
        isDeleted: { $ne: true },
        isActive: { $ne: false },
        ...(category ? { category } : {}),
    });

    const stockTotals = await getStockTotalsByMaterial(
        materials.map((material: any) => String(material._id)),
        plantId
    );

    return materials
        .map((material) => {
            const totalCurrentStock = stockTotals.get(String((material as any)._id)) ?? 0;
            return {
                ...material.toObject(),
                totalCurrentStock,
                lowStock: totalCurrentStock < (material.minStockLevel ?? 0),
            };
        })
        .filter((material) => material.lowStock);
};


type ReportGroupBy = 'day' | 'week' | 'month' | 'quarter';

type MaterialReportFilters = {
    plantId?: string;
    startDate?: Date;
    endDate?: Date;
    materialId?: string;
    category?: string;
    supplierId?: string;
    status?: string;
    groupBy: ReportGroupBy;
};


const buildReportFilters = (query: Request['query']): MaterialReportFilters => {
    const groupBy = ['day', 'week', 'month', 'quarter'].includes(String(query.groupBy))
        ? (String(query.groupBy) as ReportGroupBy)
        : 'month';

    return {
        plantId: query.plantId ? String(query.plantId) : undefined,
        startDate: reportBound(query.startDate),
        endDate: reportBound(query.endDate, true),
        materialId: query.materialId ? String(query.materialId) : undefined,
        category: query.category ? String(query.category) : undefined,
        supplierId: query.supplierId ? String(query.supplierId) : undefined,
        status: query.status ? String(query.status) : undefined,
        groupBy,
    };
};

const getMaterialIdsForReport = async (filters: MaterialReportFilters) => {
    const materialFilter: Record<string, any> = {
        isDeleted: { $ne: true },
        isActive: { $ne: false },
    };

    if (filters.materialId) {
        materialFilter._id = filters.materialId;
    }

    if (filters.category) {
        materialFilter.category = filters.category;
    }

    if (!filters.materialId && !filters.category) {
        return undefined;
    }

    const materials = await Material.find(materialFilter).select('_id').lean();
    return new Set(materials.map((material: any) => String(material._id)));
};

const isDateInRange = (date: Date, filters: MaterialReportFilters) => {
    if (filters.startDate && date < filters.startDate) return false;
    if (filters.endDate && date > filters.endDate) return false;
    return true;
};


const getSourcePurchaseRequest = (order: any, item: any) => {
    const requestId = toId(item.purchaseRequestId);
    const requests = order?.purchaseRequestIds ?? [];
    if (requestId) {
        const request = requests.find((entry: any) => toId(entry) === requestId);
        if (request) return request;
    }
    return requests.length === 1 ? requests[0] : undefined;
};

const getSourcePurchaseRequestItem = (order: any, item: any) => {
    const request = getSourcePurchaseRequest(order, item);
    const requestItems = request?.items ?? [];
    const materialId = toId(item.materialId);

    // Legacy PO items created before item-level plantId only keep PR id/name/material.
    // Prefer materialId, then materialName as a best-effort fallback for old data.
    const source = item.sourceLines?.[0];
    if (source?.requestItemIndex != null && requestItems[source.requestItemIndex]) {
        return requestItems[source.requestItemIndex];
    }
    return (
        requestItems.find((entry: any) => materialId && toId(entry.materialId) === materialId) ??
        requestItems.find((entry: any) => entry.materialName && entry.materialName === item.materialName)
    );
};

export const getReportOrderItemPlantId = (order: any, item: any) => {
    const itemPlantId = toId(item.plantId);
    if (itemPlantId) return itemPlantId;

    const sourceItem = getSourcePurchaseRequestItem(order, item);
    const sourceItemPlantId = toId(sourceItem?.plantId);
    if (sourceItemPlantId) return sourceItemPlantId;

    // Fallback for legacy data before item-level plantId existed.
    const sourceRequest = getSourcePurchaseRequest(order, item);
    return toId(sourceRequest?.plantId) || toId(order?.plantId) || process.env.MAIN_PLANT_ID;
};

const itemMatchesReportFilters = (
    item: any,
    filters: MaterialReportFilters,
    materialIds?: Set<string>,
    fallbackSupplierId?: string,
    order?: any
) => {
    const itemMaterialId = toId(item.materialId);
    if (materialIds && (!itemMaterialId || !materialIds.has(itemMaterialId))) return false;

    if (filters.plantId && getReportOrderItemPlantId(order, item) !== filters.plantId) return false;

    if (filters.supplierId) {
        const supplierId = toId(item.supplierId) || fallbackSupplierId;
        if (supplierId !== filters.supplierId) return false;
    }

    return true;
};

const getReportOrderItems = (order: any, filters: MaterialReportFilters, materialIds?: Set<string>) =>
    ((order.items ?? []) as any[]).filter(
        (item) =>
            item?.lineStatus !== 'cancelled' &&
            itemMatchesReportFilters(item, filters, materialIds, toId(order.supplierId), order)
    );

const sumItemsAmount = (items: any[], key: 'totalWithVat' | 'totalPrice' = 'totalWithVat') =>
    items.reduce((sum, item) => sum + Number(item[key] ?? item.totalPrice ?? 0), 0);

const getItemSupplierName = (item: any) =>
    item.supplierName || (item.supplierId && typeof item.supplierId === 'object' ? item.supplierId.name : undefined);

const getOrderSupplierInfo = (order: any, items: any[] = order.items ?? []) => {
    const orderSupplierId = toId(order.supplierId);
    const orderSupplierName = order.supplierName || order.supplierId?.name;

    if (orderSupplierId || orderSupplierName) {
        return {
            supplierId: orderSupplierId,
            supplierName: orderSupplierName || 'Chua gan nha cung cap',
        };
    }

    const itemSuppliers = new Map<string, { supplierId?: string; supplierName: string }>();

    items.forEach((item) => {
        const supplierId = toId(item.supplierId);
        const supplierName = getItemSupplierName(item);
        const key = supplierId || supplierName;
        if (!key || !supplierName) return;
        itemSuppliers.set(key, { supplierId, supplierName });
    });

    const suppliers = Array.from(itemSuppliers.values());
    if (suppliers.length === 1) return suppliers[0];
    if (suppliers.length > 1) {
        return {
            supplierId: undefined,
            supplierName: `Nhieu nha cung cap (${suppliers.length})`,
        };
    }

    return {
        supplierId: undefined,
        supplierName: 'Chua gan nha cung cap',
    };
};

// Project receipts and supplier credits by their own dates, never by order creation.
export const getPurchaseOrdersForReport = async (filters: MaterialReportFilters, materialIds?: Set<string>) => {
    const bounds = {
        ...(filters.startDate ? { $gte: filters.startDate } : {}),
        ...(filters.endDate ? { $lte: filters.endDate } : {}),
    };
    const hasBounds = Boolean(filters.startDate || filters.endDate);
    const returns = await ReturnRecord.find({
        isDeleted: { $ne: true }, ...(hasBounds ? { returnedAt: bounds } : {}),
    }).lean();
    const credits = new Map<string, typeof returns>();
    for (const row of returns) {
        const id = String(row.purchaseOrderId);
        if (!credits.has(id)) credits.set(id, []);
        credits.get(id)!.push(row);
    }
    const orders = await PurchaseOrder.find({
        isDeleted: { $ne: true }, status: { $in: ['received', 'partially_received'] },
        ...(hasBounds ? { $or: [
            { 'items.receipts.at': bounds }, { receivedAt: bounds },
            { receivedAt: null }, { _id: { $in: [...credits.keys()] } },
        ] } : {}),
    }).populate('purchaseRequestIds', 'items plantId requestCode').populate('supplierId', 'name')
        .populate('items.supplierId', 'name').lean();
    const data: any[] = [];
    for (const order of orders) {
        if (filters.status && order.status !== filters.status) continue;
        const items: any[] = [];
        const push = (source: any, quantity: number, at: Date, refund?: number, legacy = false, reference?: string) => {
            if (!itemMatchesReportFilters(source, filters, materialIds, toId(order.supplierId), order)) return;
            const sourcePrice = getSourcePurchaseRequestItem(order, source);
            const referencePrice = sourcePrice?.estimatedPrice || sourcePrice?.unitPrice || source.unitPrice;
            const gross = refund == null ? lineValue(source, quantity) : 0;
            const estimate = refund == null ? lineValue({ ...source, unitPrice: referencePrice }, quantity) : 0;
            items.push({
                ...source, quantityReceived: quantity, quantityRequested: quantity, totalWithVat: gross,
                effectiveDate: at, legacy, reference, refund: refund ?? 0, isReturn: refund != null,
                net: money(gross - (refund ?? 0)), estimate,
            });
        };
        for (const item of order.items) {
            for (const row of lineReceipts(order, item)) {
                const at = new Date(row.at);
                if (isDateInRange(at, filters)) push(item, row.quantity, at, undefined, row.legacy);
            }
        }
        for (const record of credits.get(String(order._id)) || []) {
            for (const row of record.items) {
                const index = returnLineIndex(order.items, row);
                const source = order.items[index];
                // Legacy returns with an ambiguous source stay visible; don't assign them to a guessed line.
                push(source || { ...row, plantId: order.plantId }, row.quantityReturned, record.returnedAt,
                    row.refundWithVat ?? lineValue(row, row.quantityReturned), !source, record.returnCode || undefined);
            }
        }
        if (items.length) data.push({ ...order, items });
    }
    return data;
};

const refunded = (items: any[]) => money(items.reduce((sum, item) => sum + item.refund, 0));
const lastReceiptInPeriod = (items: any[]) => items.reduce<Date | undefined>((date, item) =>
    !item.isReturn && (!date || date < item.effectiveDate) ? item.effectiveDate : date, undefined);
const estimated = (items: any[]) => money(items.reduce((sum, item) => sum + item.estimate, 0));
const outboundStock = {
    isDeleted: { $ne: true }, type: 'export',
    relatedType: { $ne: 'supplier_return' }, note: { $not: /^Trả hàng NCC - / },
};
const issueValue = { $ifNull: ['$items.totalWithVat', '$items.totalPrice', 0] };

export const getAllMaterials = async (req: Request, res: Response, next: NextFunction) => {
    const filter = buildMaterialFilter(req.query);
    const { page, limit, skip } = getPagination(req.query as Record<string, any>);
    const sort = String(req.query.sort || 'name')
        .split(',')
        .join(' ');

    const [materials, total] = await Promise.all([
        materialRepository.findMany(filter, { sort, skip, limit }),
        materialRepository.countDocuments(filter),
    ]);

    const stockPlantId = isManagerRole(req.role)
        ? req.query.plantId
            ? String(req.query.plantId)
            : undefined
        : getUserPlantId(req);
    const stockTotals = await getStockTotalsByMaterial(
        materials.map((material: any) => String(material._id)),
        stockPlantId
    );

    // includeStock=true: thêm isAvailableAtCS1 + cs1CurrentStock cho FE SR modal
    let cs1StockMap: Map<string, number> | null = null;
    if (req.query.includeStock === 'true') {
        const mainPlantId = process.env.MAIN_PLANT_ID;
        if (mainPlantId) {
            cs1StockMap = await getStockTotalsByMaterial(
                materials.map((m: any) => String(m._id)),
                mainPlantId
            );
        }
    }

    const serializedMaterials = materials.map((material) => {
        const base = serializeMaterial({
            ...material.toObject(),
            totalCurrentStock: stockTotals.get(String((material as any)._id)) ?? 0,
        });
        if (cs1StockMap) {
            const cs1Stock = cs1StockMap.get(String((material as any)._id)) ?? 0;
            return { ...base, cs1CurrentStock: cs1Stock, isAvailableAtCS1: cs1Stock > 0 };
        }
        return base;
    });

    return res.status(StatusCodes.OK).json(
        customResponse({
            data: buildPaginatedResponse(serializedMaterials, total, page, limit),
            message: 'Lay danh muc vat tu thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const getMaterialById = async (req: Request, res: Response, next: NextFunction) => {
    const material = await materialRepository.findById(String(req.params.id));

    if (!material) {
        throw new NotFoundError('Khong tim thay vat tu');
    }

    const stockPlantFilter = buildPlantScopeFilter(req);
    const inventoryStocks = await (InventoryStock as any)
        .find({
            materialId: req.params.id,
            isDeleted: { $ne: true },
            ...stockPlantFilter,
        })
        .populate('materialId')
        .populate('plantId');

    const totalCurrentStock = inventoryStocks.reduce(
        (sum: number, stock: any) => sum + Number(stock.currentStock ?? 0),
        0
    );

    return res.status(StatusCodes.OK).json(
        customResponse({
            data: {
                ...serializeMaterial({
                    ...material.toObject(),
                    totalCurrentStock,
                }),
                inventoryByPlant: inventoryStocks.map(serializeInventoryStock),
            },
            message: 'Lay chi tiet vat tu thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const createMaterial = async (req: Request, res: Response, next: NextFunction) => {
    await ensureMaterialCodeAvailable(req.body.code);

    const material = await materialRepository.create({
        ...req.body,
        ...normalizePolicy(req.body),
        code: req.body.code?.trim() || undefined,
        createdBy: req.userId,
        updatedBy: req.userId,
    });

    const createdMaterial = await materialRepository.findById(String(material._id));

    return res.status(StatusCodes.CREATED).json(
        customResponse({
            data: serializeMaterial(createdMaterial),
            message: 'Tao vat tu thanh cong',
            status: StatusCodes.CREATED,
            success: true,
        })
    );
};

export const updateMaterial = async (req: Request, res: Response, next: NextFunction) => {
    await ensureMaterialCodeAvailable(req.body.code, String(req.params.id));

    const current = await Material.findOne({ _id: req.params.id, isDeleted: { $ne: true } }).lean();
    if (!current) throw new NotFoundError('Không tìm thấy vật tư');
    const policy = normalizePolicy(req.body, current);
    const changeUnit = req.body.unit != null && !sameUnit(req.body.unit, current.unit);
    const changeMode = policy.reuseTrackingMode !== (current.reuseTrackingMode ?? 'none');
    if (changeUnit && (await InventoryStock.collection.findOne({ materialId: current._id, currentStock: { $ne: 0 } }) ||
        await StockMovement.exists({ materialId: current._id }) ||
        await PurchaseOrder.exists({ 'items.materialId': current._id, isDeleted: { $ne: true } }))) {
        throw new BadRequestError('Mã đã có tồn hoặc giao dịch. Không đổi đơn vị tồn khi chưa đối chiếu chuyển đổi.');
    }
    if ((changeUnit || changeMode || policy.issuePolicy !== issuePolicyOf(current)) &&
        await DistributionRecordModel.exists({
            'items.materialId': current._id, status: { $in: ['draft', 'pending'] }, isDeleted: { $ne: true },
        })) throw new BadRequestError('Có phiếu cấp chưa chốt. Hãy xử lý phiếu trước khi thay đổi chính sách.');
    if (changeUnit || changeMode || req.body.isActive === false) {
        await ensureMaterialCustodyCanBeDisabled(String(req.params.id));
    }

    const material = await materialRepository.updateById(String(req.params.id), {
        ...req.body,
        ...policy,
        code: req.body.code?.trim() || undefined,
        updatedBy: req.userId,
    });

    if (!material) {
        throw new NotFoundError('Khong tim thay vat tu');
    }

    return res.status(StatusCodes.OK).json(
        customResponse({
            data: serializeMaterial(material),
            message: 'Cap nhat vat tu thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const deleteMaterial = async (req: Request, res: Response, next: NextFunction) => {
    await ensureMaterialCustodyCanBeDisabled(String(req.params.id));

    const material = await materialRepository.softDeleteById(String(req.params.id), {
        isActive: false,
        isDeleted: true,
        deletedAt: new Date(),
        updatedBy: req.userId,
    });

    if (!material) {
        throw new NotFoundError('Khong tim thay vat tu');
    }

    return res.status(StatusCodes.OK).json(
        customResponse({
            data: null,
            message: 'Xoa vat tu thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const getLowStockMaterials = async (req: Request, res: Response, next: NextFunction) => {
    const materials = await getLowStockMaterialsData(req, req.query.category ? String(req.query.category) : undefined);

    return res.status(StatusCodes.OK).json(
        customResponse({
            data: materials.map(serializeMaterial),
            message: 'Lay danh sach vat tu duoi nguong ton kho thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const getMaterialReportsSummary = async (req: Request, res: Response, next: NextFunction) => {
    const filters = buildReportFilters(req.query);
    const materialIds = await getMaterialIdsForReport(filters);

    const materialCountFilter: Record<string, any> = {
        isDeleted: { $ne: true },
        isActive: { $ne: false },
        ...(filters.category ? { category: filters.category } : {}),
        ...(filters.materialId ? { _id: filters.materialId } : {}),
    };

    const requestFilter: Record<string, any> = {
        isDeleted: { $ne: true },
        status: 'pending',
    };
    if (filters.startDate || filters.endDate) {
        requestFilter.createdAt = {};
        if (filters.startDate) requestFilter.createdAt.$gte = filters.startDate;
        if (filters.endDate) requestFilter.createdAt.$lte = filters.endDate;
    }
    const pendingRequestFilter: Record<string, any> = { ...requestFilter };
    const materialObjectIds = materialIds
        ? Array.from(materialIds).map((id) => new mongoose.Types.ObjectId(id))
        : undefined;
    if (filters.plantId) {
        const plantObjectId = new mongoose.Types.ObjectId(filters.plantId);
        const itemElemMatch: Record<string, any> = { plantId: plantObjectId };
        if (materialObjectIds) itemElemMatch.materialId = { $in: materialObjectIds };

        pendingRequestFilter.$or = [
            { items: { $elemMatch: itemElemMatch } },
            {
                plantId: plantObjectId,
                'items.plantId': { $exists: false },
                ...(materialObjectIds ? { 'items.materialId': { $in: materialObjectIds } } : {}),
            },
        ];
    } else if (materialObjectIds) {
        pendingRequestFilter['items.materialId'] = { $in: materialObjectIds };
    }

    const [totalMaterials, pendingRequestCount, lowStockMaterials, purchaseOrders, DistributionRecord] =
        await Promise.all([
            Material.countDocuments(materialCountFilter),
            PurchaseRequest.countDocuments(pendingRequestFilter),
            getLowStockMaterialsData(req),
            getPurchaseOrdersForReport(filters, materialIds),

            import('@/models/DistributionRecord').then((m) => m.default),
        ]);



    const distributionMatch: Record<string, any> = {
        isDeleted: { $ne: true },
        status: { $in: ['distributed', 'confirmed'] },
        ...(filters.plantId ? { toPlantId: new mongoose.Types.ObjectId(filters.plantId) } : {}),
    };
    Object.assign(distributionMatch, issuePeriodFilter(filters));
    if (materialIds) {
        distributionMatch['items.materialId'] = {
            $in: Array.from(materialIds).map((id) => new mongoose.Types.ObjectId(id)),
        };
    }

    const distributionAgg = await DistributionRecord.aggregate([
        { $match: distributionMatch },
        { $unwind: '$items' },
        ...(materialIds
            ? [
                  {
                      $match: {
                          'items.materialId': {
                              $in: Array.from(materialIds).map((id) => new mongoose.Types.ObjectId(id)),
                          },
                      },
                  },
              ]
            : []),
        {
            $group: {
                _id: null,
                totalWithVat: { $sum: issueValue },
                missingPrices: { $sum: { $cond: [{ $and: [
                    { $gt: ['$items.quantity', 0] }, { $lte: [issueValue, 0] },
                ] }, 1, 0] } },
                count: { $addToSet: '$_id' },
            },
        },
    ]);

    const totalPurchaseCost = purchaseOrders.reduce((sum, order: any) => {
        const items = getReportOrderItems(order, filters, materialIds);
        return sum + sumItemsAmount(items, 'totalWithVat');
    }, 0);
    const lines = purchaseOrders.flatMap((order) => order.items);
    const totalRefund = refunded(lines);
    const totalDistributionCost = Number(distributionAgg[0]?.totalWithVat ?? 0);
    const distributionRecordCount = Number(distributionAgg[0]?.count?.length ?? 0);
    const totalEstimated = estimated(lines);

    return res.status(StatusCodes.OK).json(
        customResponse({
            data: {
                totalMaterials,
                totalMonthlyCost: Number(totalPurchaseCost.toFixed(2)),
                totalPurchaseCost: Number(totalPurchaseCost.toFixed(2)),
                totalDistributionCost: Number(totalDistributionCost.toFixed(2)),
                totalRefund: Number(totalRefund.toFixed(2)),
                totalNetPurchaseCost: money(totalPurchaseCost - totalRefund),
                totalPriceVariance: money(totalPurchaseCost - totalEstimated),
                legacyReceiptCount: lines.filter((line) => line.legacy).length,
                missingPurchasePrices: lines.filter((line) => !line.isReturn && !line.totalWithVat).length,
                missingDistributionPrices: distributionAgg[0]?.missingPrices || 0,
                distributionRecordCount,
                pendingRequestCount,
                lowStockCount: lowStockMaterials.length,
            },
            message: 'Lay bao cao tong quan vat tu thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const getMaterialCostByPeriodReport = async (req: Request, res: Response, next: NextFunction) => {
    const filters = buildReportFilters({
        ...req.query,
        groupBy: req.query.period === 'quarter' ? 'quarter' : req.query.groupBy,
    });
    const materialIds = await getMaterialIdsForReport(filters);

    const purchaseOrders = await getPurchaseOrdersForReport(filters, materialIds);

    // Tách OPEX/CAPEX theo Material.costType để chart mua không bị "độn" tiền mua máy/CCDC.
    const capexTypeSet = new Set<string>(CAPEX_COST_TYPES);
    const costTypeDocs = await Material.find({ isDeleted: { $ne: true } })
        .select('_id costType')
        .lean();
    const costTypeMap = new Map<string, string | undefined>(
        costTypeDocs.map((m: any) => [String(m._id), m.costType || undefined])
    );

    const groupedData: Record<string, { total: number; gross: number; opex: number; capex: number }> = {};
    for (const order of purchaseOrders) {
        for (const item of order.items) {
            const key = reportPeriod(item.effectiveDate, filters.groupBy);
            const row = groupedData[key] ??= { total: 0, gross: 0, opex: 0, capex: 0 };
            row.gross = money(row.gross + item.totalWithVat);
            const group = capexTypeSet.has(costTypeMap.get(toId(item.materialId) ?? '') || '') ? 'capex' : 'opex';
            row[group] = money(row[group] + item.net);
            row.total = money(row.total + item.net);
        }
    }

    const data = Object.entries(groupedData)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([label, row]) => ({
            period: label,
            totalAmount: row.total,
            grossAmount: row.gross,
            opexAmount: row.opex,
            capexAmount: row.capex,
        }));

    return res.status(StatusCodes.OK).json(
        customResponse({
            data,
            message: 'Lay bao cao chi phi theo ky thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const getMaterialReportBySupplier = async (req: Request, res: Response, next: NextFunction) => {
    const filters = buildReportFilters(req.query);
    const materialIds = await getMaterialIdsForReport(filters);
    const purchaseOrders = await getPurchaseOrdersForReport(filters, materialIds);

    const groupedData: Record<
        string,
        { supplierId?: string; supplierName: string; totalAmount: number; orderCount: Set<string> }
    > = {};

    purchaseOrders.forEach((order: any) => {
        getReportOrderItems(order, filters, materialIds).forEach((item: any) => {
            const supplierId = toId(item.supplierId) || toId(order.supplierId);
            const supplierName =
                getItemSupplierName(item) || order.supplierName || order.supplierId?.name || 'Chua gan nha cung cap';
            const key = supplierId || supplierName;
            if (!groupedData[key]) {
                groupedData[key] = { supplierId, supplierName, totalAmount: 0, orderCount: new Set() };
            }
            groupedData[key].totalAmount += item.net;
            groupedData[key].orderCount.add(String(order._id));
        });
    });

    const data = Object.values(groupedData)
        .map(({ supplierId, supplierName, totalAmount, orderCount }) => ({
            supplierId,
            supplierName,
            totalAmount: money(totalAmount),
            orderCount: orderCount.size,
        }))
        .sort((a, b) => b.totalAmount - a.totalAmount);

    return res.status(StatusCodes.OK).json(
        customResponse({
            data,
            message: 'Lay bao cao chi phi theo nha cung cap thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const getMaterialPriceComparisonReport = async (req: Request, res: Response, next: NextFunction) => {
    const filters = buildReportFilters(req.query);
    const materialIds = await getMaterialIdsForReport(filters);
    const purchaseOrders = await getPurchaseOrdersForReport(filters, materialIds);

    const data = purchaseOrders.map((order: any) => {
        const items = getReportOrderItems(order, filters, materialIds);
        const supplierInfo = getOrderSupplierInfo(order, items);
        const estimatedTotal = estimated(items);
        const actualTotal = Number(sumItemsAmount(items, 'totalWithVat').toFixed(2));
        const refundTotal = refunded(items);
        const netActual = money(actualTotal - refundTotal);

        return {
            orderId: String(order._id),
            orderCode: order.orderCode,
            supplierId: supplierInfo.supplierId,
            supplierName: supplierInfo.supplierName,
            requestCodes: (order.purchaseRequestIds ?? []).map((r: any) => r.requestCode),
            estimatedTotal: Number(estimatedTotal.toFixed(2)),
            actualTotal,
            refundTotal: Number(refundTotal.toFixed(2)),
            netActual,
            difference: money(actualTotal - estimatedTotal),
            orderedAt: order.orderedAt ? new Date(order.orderedAt).toISOString() : undefined,
            receivedAt: lastReceiptInPeriod(items)?.toISOString(),
            status: order.status,
        };
    });

    return res.status(StatusCodes.OK).json(
        customResponse({
            data,
            message: 'Lay bao cao so sanh gia de xuat va gia thuc te thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const getTopMaterials = async (req: Request, res: Response, next: NextFunction) => {
    const filters = buildReportFilters(req.query);
    const materialIds = await getMaterialIdsForReport(filters);
    const limit = Math.min(Number(req.query.limit) || 20, 100);

    const txFilter: Record<string, any> = { ...outboundStock };
    if (filters.plantId) txFilter.plantId = new mongoose.Types.ObjectId(filters.plantId);
    if (materialIds) {
        txFilter.materialId = { $in: Array.from(materialIds).map((id) => new mongoose.Types.ObjectId(id)) };
    }
    if (filters.startDate || filters.endDate) {
        txFilter.createdAt = {};
        if (filters.startDate) txFilter.createdAt.$gte = filters.startDate;
        if (filters.endDate) txFilter.createdAt.$lte = filters.endDate;
    }

    const StockTransaction = (await import('@/models/StockTransaction')).default;

    const agg = await StockTransaction.aggregate([
        { $match: txFilter },
        {
            $group: {
                _id: '$materialId',
                totalQuantityOut: { $sum: { $abs: '$quantity' } },
            },
        },
        { $sort: { totalQuantityOut: -1 } },
        { $limit: limit },
        {
            $lookup: {
                from: 'materials',
                localField: '_id',
                foreignField: '_id',
                as: 'material',
            },
        },
        { $unwind: { path: '$material', preserveNullAndEmptyArrays: false } },
        {
            $lookup: {
                from: 'inventorystocks',
                let: { mid: '$_id' },
                pipeline: [
                    {
                        $match: {
                            $expr: { $eq: ['$materialId', '$$mid'] },
                            isDeleted: { $ne: true },
                            ...(filters.plantId ? { plantId: new mongoose.Types.ObjectId(filters.plantId) } : {}),
                        },
                    },
                    { $group: { _id: null, total: { $sum: '$currentStock' } } },
                ],
                as: 'stockAgg',
            },
        },
    ]);

    const data = agg.map((row: any) => ({
        materialId: String(row._id),
        materialCode: row.material?.code || '',
        materialName: row.material?.name || '',
        category: row.material?.category || '',
        unit: row.material?.unit || '',
        totalQuantityOut: row.totalQuantityOut,
        currentStock: row.stockAgg?.[0]?.total ?? 0,
        minStockLevel: row.material?.minStockLevel ?? 0,
    }));

    return res.status(StatusCodes.OK).json(
        customResponse({
            data,
            message: 'Lay top vat tu tieu thu thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const exportMaterialCatalogExcel = async (req: Request, res: Response, next: NextFunction) => {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Danh mục vật tư');

    ws.columns = [
        { header: 'Mã vật tư', key: 'code', width: 18 },
        { header: 'Tên vật tư', key: 'name', width: 35 },
        { header: 'Nhóm / Category', key: 'category', width: 22 },
        { header: 'Đơn vị tính', key: 'unit', width: 14 },
        { header: 'Ngưỡng tối thiểu', key: 'minStockLevel', width: 18 },
        { header: 'Mô tả', key: 'description', width: 40 },
        { header: 'Trạng thái', key: 'isActive', width: 14 },
        { header: 'Chính sách cấp', key: 'issuePolicy', width: 26 },
        { header: 'Đơn vị mua', key: 'purchaseUnit', width: 16 },
        { header: 'ĐVT tồn / ĐVT mua', key: 'packSize', width: 21 },
    ];

    // Style header row
    ws.getRow(1).eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A3A5C' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
    });
    ws.getRow(1).height = 22;

    const materials = await Material.find(buildMaterialFilter(req.query)).sort('name').lean();

    materials.forEach((m: any) => {
        ws.addRow({
            code: m.code || '',
            name: m.name,
            category: m.category || '',
            unit: m.unit,
            minStockLevel: m.minStockLevel ?? 0,
            description: m.description || '',
            isActive: m.isActive !== false ? 'Hoạt động' : 'Ngừng',
            issuePolicy: issuePolicies[issuePolicyOf(m)],
            purchaseUnit: m.purchasePack?.unit || m.unit,
            packSize: m.purchasePack?.size || 1,
        });
    });

    const buffer = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="danh-muc-vat-tu.xlsx"');
    return res.send(Buffer.from(buffer));
};

export const downloadMaterialImportTemplate = async (req: Request, res: Response, next: NextFunction) => {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Mẫu nhập vật tư');

    ws.columns = [
        { header: 'Mã vật tư (*)', key: 'code', width: 18 },
        { header: 'Tên vật tư (*)', key: 'name', width: 35 },
        { header: 'Nhóm / Category', key: 'category', width: 22 },
        { header: 'Đơn vị tính (*)', key: 'unit', width: 14 },
        { header: 'Ngưỡng tối thiểu', key: 'minStockLevel', width: 18 },
        { header: 'Mô tả', key: 'description', width: 40 },
    ];

    ws.getRow(1).eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A3A5C' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
    });
    ws.getRow(1).height = 22;

    // Sample rows
    [
        { code: 'VT001', name: 'Chỉ may trắng', category: 'Kim chỉ', unit: 'Cuộn', minStockLevel: 50, description: '' },
        {
            code: 'VT002',
            name: 'Dầu máy may',
            category: 'Dầu nhớt',
            unit: 'Lít',
            minStockLevel: 10,
            description: 'Dầu bôi trơn',
        },
    ].forEach((row) => ws.addRow(row));

    // Note sheet
    const noteWs = wb.addWorksheet('Hướng dẫn');
    noteWs.getColumn(1).width = 80;
    [
        ['HƯỚNG DẪN NHẬP LIỆU'],
        [''],
        ['(*) = Bắt buộc'],
        ['- Mã vật tư: Duy nhất trong hệ thống, không trùng lặp'],
        ['- Tên vật tư: Bắt buộc'],
        ['- Đơn vị tính: Bắt buộc (VD: Cái, Cuộn, Lít, Kg, Hộp...)'],
        ['- Ngưỡng tối thiểu: Số nguyên >= 0, mặc định 0'],
        ['- Nếu mã đã tồn tại: hệ thống sẽ CẬP NHẬT thông tin vật tư đó'],
        ['- Nếu mã chưa tồn tại: hệ thống sẽ TẠO MỚI'],
    ].forEach(([text]) => {
        const row = noteWs.addRow([text]);
        if (text?.startsWith('HƯỚNG')) row.getCell(1).font = { bold: true, size: 13 };
    });

    const buffer = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="mau-nhap-vat-tu.xlsx"');
    return res.send(Buffer.from(buffer));
};

export const importMaterialExcel = async (req: Request, res: Response, next: NextFunction) => {
    if (!req.file) throw new BadRequestError('Vui lòng chọn file Excel');

    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(req.file.buffer) as any);
    const ws = wb.worksheets[0];
    if (!ws) throw new BadRequestError('File Excel không hợp lệ');

    type RowResult = {
        row: number;
        code: string;
        name: string;
        action: 'created' | 'updated' | 'error';
        reason?: string;
    };
    const results: RowResult[] = [];
    const dataRows: Array<{
        rowNum: number;
        code: string;
        name: string;
        category: string;
        unit: string;
        minStockLevel: number;
        description: string;
    }> = [];

    ws.eachRow((row, rowNum) => {
        if (rowNum === 1) return;
        const code = String(row.getCell(1).value ?? '').trim();
        const name = String(row.getCell(2).value ?? '').trim();
        const category = String(row.getCell(3).value ?? '').trim();
        const unit = String(row.getCell(4).value ?? '').trim();
        const minStockLevel = Number(row.getCell(5).value ?? 0);
        const description = String(row.getCell(6).value ?? '').trim();
        if (!code && !name) return;
        dataRows.push({ rowNum, code, name, category, unit, minStockLevel, description });
    });

    for (const { rowNum, code, name, category, unit, minStockLevel, description } of dataRows) {
        if (!name) {
            results.push({ row: rowNum, code, name, action: 'error', reason: 'Tên vật tư không được để trống' });
            continue;
        }
        if (!unit) {
            results.push({ row: rowNum, code, name, action: 'error', reason: 'Đơn vị tính không được để trống' });
            continue;
        }
        if (isNaN(minStockLevel) || minStockLevel < 0) {
            results.push({ row: rowNum, code, name, action: 'error', reason: 'Ngưỡng tối thiểu phải >= 0' });
            continue;
        }

        try {
            const existing = code
                ? await Material.findOne({ code, isDeleted: { $ne: true } })
                      .select('_id unit')
                      .lean()
                : null;

            if (existing) {
                if (!sameUnit(existing.unit, unit)) throw new BadRequestError('Không đổi đơn vị tồn qua Excel');
                await materialRepository.updateById(String(existing._id), {
                    name,
                    category: category || undefined,
                    minStockLevel: minStockLevel || 0,
                    description: description || undefined,
                    updatedBy: req.userId,
                });
                results.push({ row: rowNum, code, name, action: 'updated' });
            } else {
                // Check duplicate name if no code
                if (!code) {
                    const dupName = await Material.findOne({ name, isDeleted: { $ne: true } })
                        .select('_id')
                        .lean();
                    if (dupName) {
                        results.push({
                            row: rowNum,
                            code,
                            name,
                            action: 'error',
                            reason: 'Tên vật tư đã tồn tại (không có mã để phân biệt)',
                        });
                        continue;
                    }
                }
                await materialRepository.create({
                    code: code || undefined,
                    name,
                    category: category || undefined,
                    unit,
                    minStockLevel: minStockLevel || 0,
                    description: description || undefined,
                    isActive: true,
                    createdBy: req.userId,
                    updatedBy: req.userId,
                });
                results.push({ row: rowNum, code, name, action: 'created' });
            }
        } catch (err: any) {
            results.push({ row: rowNum, code, name, action: 'error', reason: err?.message || 'Lỗi không xác định' });
        }
    }

    const created = results.filter((r) => r.action === 'created').length;
    const updated = results.filter((r) => r.action === 'updated').length;
    const errors = results.filter((r) => r.action === 'error').length;

    return res.status(StatusCodes.OK).json(
        customResponse({
            data: { created, updated, errors, total: dataRows.length, rows: results },
            message: `Import hoàn tất: ${created} tạo mới, ${updated} cập nhật, ${errors} lỗi`,
            status: StatusCodes.OK,
            success: true,
        })
    );
};

// ─── MATERIAL IMPORT HELPERS ─────────────────────────────────────────────────

type MaterialImportRow = {
    rowNumber: number;
    isValid: boolean;
    values: { code: string; name: string; category: string; unit: string; minStockLevel: number; description: string };
    errors: string[];
    action?: 'create' | 'update';
    payload?: Record<string, any>;
};

const parseMaterialImportRows = async (fileBuffer: Buffer): Promise<MaterialImportRow[]> => {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(fileBuffer as any);
    const ws = wb.worksheets[0];
    if (!ws) throw new BadRequestError('File Excel không hợp lệ');

    const rows: MaterialImportRow[] = [];

    ws.eachRow((row, rowNum) => {
        if (rowNum === 1) return;
        const code = String(row.getCell(1).value ?? '').trim();
        const name = String(row.getCell(2).value ?? '').trim();
        const category = String(row.getCell(3).value ?? '').trim();
        const unit = String(row.getCell(4).value ?? '').trim();
        const minStockLevel = Number(row.getCell(5).value ?? 0);
        const description = String(row.getCell(6).value ?? '').trim();
        if (!code && !name) return;

        const errors: string[] = [];
        if (!name) errors.push('Tên vật tư không được để trống');
        if (!unit) errors.push('Đơn vị tính không được để trống');
        if (isNaN(minStockLevel) || minStockLevel < 0) errors.push('Ngưỡng tối thiểu phải >= 0');

        rows.push({
            rowNumber: rowNum,
            isValid: errors.length === 0,
            values: {
                code,
                name,
                category,
                unit,
                minStockLevel: isNaN(minStockLevel) ? 0 : minStockLevel,
                description,
            },
            errors,
            payload:
                errors.length === 0
                    ? {
                          code: code || undefined,
                          name,
                          category: category || undefined,
                          unit,
                          minStockLevel: minStockLevel || 0,
                          description: description || undefined,
                      }
                    : undefined,
        });
    });

    if (!rows.length) throw new BadRequestError('File không có dòng dữ liệu');

    // Kiểm tra trùng mã trong file
    const codeCount = new Map<string, number>();
    rows.forEach((r) => {
        if (r.values.code) codeCount.set(r.values.code, (codeCount.get(r.values.code) ?? 0) + 1);
    });
    rows.forEach((r) => {
        if (r.values.code && (codeCount.get(r.values.code) ?? 0) > 1) {
            r.errors.push('Mã vật tư bị trùng trong file');
            r.isValid = false;
            r.payload = undefined;
        }
    });

    // Kiểm tra mã đã tồn tại trong DB → action = update
    const codes = rows.filter((r) => r.payload?.code).map((r) => r.payload!.code);
    const existingMap = new Map<string, string>();
    const existingUnits = new Map<string, string>();
    if (codes.length) {
        const existing = await Material.find({ code: { $in: codes }, isDeleted: { $ne: true } })
            .select('_id code unit')
            .lean();
        existing.forEach((m) => existingUnits.set(m.code!, m.unit));
        existing.forEach((m: any) => existingMap.set(m.code, String(m._id)));
    }

    rows.forEach((r) => {
        if (!r.payload) return;
        if (r.payload.code && existingMap.has(r.payload.code)) {
            if (!sameUnit(existingUnits.get(r.payload.code), r.payload.unit)) {
                r.errors.push('Không đổi đơn vị tồn qua Excel. Kiểm tra quy cách tại danh mục vật tư.');
                r.isValid = false;
                r.payload = undefined;
                return;
            }
            delete r.payload.unit;
            r.action = 'update';
            r.payload._existingId = existingMap.get(r.payload.code);
        } else {
            r.action = 'create';
        }
    });

    // Kiểm tra trùng tên trong DB cho rows không có mã (sẽ tạo mới)
    const namesToCheck = rows
        .filter((r) => r.action === 'create' && !r.payload?.code && r.payload?.name)
        .map((r) => r.payload!.name);
    if (namesToCheck.length) {
        const dupNames = await Material.find({ name: { $in: namesToCheck }, isDeleted: { $ne: true } })
            .select('name')
            .lean();
        const dupNameSet = new Set(dupNames.map((m: any) => m.name));
        rows.forEach((r) => {
            if (r.action === 'create' && !r.payload?.code && r.payload?.name && dupNameSet.has(r.payload.name)) {
                r.errors.push('Tên vật tư đã tồn tại (không có mã để phân biệt)');
                r.isValid = false;
                r.action = undefined;
                r.payload = undefined;
            }
        });
    }

    // Kiểm tra trùng tên trong chính file (rows không có mã)
    const nameInFileCount = new Map<string, number>();
    rows.forEach((r) => {
        if (!r.values.code && r.values.name)
            nameInFileCount.set(r.values.name, (nameInFileCount.get(r.values.name) ?? 0) + 1);
    });
    rows.forEach((r) => {
        if (!r.values.code && r.values.name && (nameInFileCount.get(r.values.name) ?? 0) > 1) {
            r.errors.push('Tên vật tư bị trùng trong file (không có mã)');
            r.isValid = false;
            r.action = undefined;
            r.payload = undefined;
        }
    });

    return rows;
};

export const previewMaterialImport = async (req: Request, res: Response, next: NextFunction) => {
    if (!req.file) throw new BadRequestError('Vui lòng chọn file Excel');

    const rows = await parseMaterialImportRows(req.file.buffer);

    return res.status(StatusCodes.OK).json(
        customResponse({
            data: {
                summary: {
                    totalRows: rows.length,
                    validRows: rows.filter((r) => r.isValid).length,
                    invalidRows: rows.filter((r) => !r.isValid).length,
                    toCreate: rows.filter((r) => r.action === 'create').length,
                    toUpdate: rows.filter((r) => r.action === 'update').length,
                },
                rows: rows.map(({ payload, ...r }) => r),
            },
            message: 'Xem trước import vật tư thành công',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const confirmMaterialImport = async (req: Request, res: Response, next: NextFunction) => {
    if (!req.file) throw new BadRequestError('Vui lòng chọn file Excel');

    const rows = await parseMaterialImportRows(req.file.buffer);
    let created = 0,
        updated = 0,
        errors = 0;

    for (const row of rows) {
        if (!row.payload || !row.isValid) {
            errors++;
            continue;
        }
        try {
            if (row.action === 'update' && row.payload._existingId) {
                const { _existingId, ...data } = row.payload;
                await materialRepository.updateById(_existingId, { ...data, updatedBy: req.userId });
                updated++;
            } else {
                await materialRepository.create({
                    ...row.payload,
                    isActive: true,
                    createdBy: req.userId,
                    updatedBy: req.userId,
                });
                created++;
            }
        } catch {
            errors++;
        }
    }

    return res.status(StatusCodes.OK).json(
        customResponse({
            data: { created, updated, errors, total: rows.length },
            message: `Import hoàn tất: ${created} tạo mới, ${updated} cập nhật, ${errors} lỗi`,
            status: StatusCodes.OK,
            success: true,
        })
    );
};

export const getDistributionCostReport = async (req: Request, res: Response, next: NextFunction) => {
    const filters = buildReportFilters(req.query);
    const materialIds = await getMaterialIdsForReport(filters);

    const matchStage: Record<string, any> = {
        isDeleted: { $ne: true },
        status: { $in: ['distributed', 'confirmed'] },
    };
    if (filters.plantId) matchStage.toPlantId = new mongoose.Types.ObjectId(filters.plantId);
    Object.assign(matchStage, issuePeriodFilter(filters));
    if (materialIds) {
        matchStage['items.materialId'] = { $in: Array.from(materialIds).map((id) => new mongoose.Types.ObjectId(id)) };
    }

    const DistributionRecord = (await import('@/models/DistributionRecord')).default;

    const byPlant = await DistributionRecord.aggregate([
        { $match: matchStage },
        { $unwind: '$items' },
        ...(materialIds
            ? [
                  {
                      $match: {
                          'items.materialId': {
                              $in: Array.from(materialIds).map((id) => new mongoose.Types.ObjectId(id)),
                          },
                      },
                  },
              ]
            : []),
        {
            $group: {
                _id: '$toPlantId',
                totalWithVat: { $sum: issueValue },
                totalAmount: { $sum: { $ifNull: ['$items.totalPrice', 0] } },
                count: { $addToSet: '$_id' },
            },
        },
        {
            $lookup: {
                from: 'plants',
                localField: '_id',
                foreignField: '_id',
                as: 'plant',
            },
        },
        { $unwind: { path: '$plant', preserveNullAndEmptyArrays: true } },
        { $sort: { totalWithVat: -1 } },
    ]);

    const byPeriod = await DistributionRecord.aggregate([
        { $match: matchStage },
        { $unwind: '$items' },
        ...(materialIds
            ? [
                  {
                      $match: {
                          'items.materialId': {
                              $in: Array.from(materialIds).map((id) => new mongoose.Types.ObjectId(id)),
                          },
                      },
                  },
              ]
            : []),
        {
            $group: {
                _id: { date: issueDate, docId: '$_id' },
                totalWithVat: { $sum: issueValue },
            },
        },
    ]);
    const periods = new Map<string, { period: string; totalWithVat: number; count: number }>();
    for (const entry of byPeriod) {
        const period = reportPeriod(entry._id.date, filters.groupBy);
        const row = periods.get(period) || { period, totalWithVat: 0, count: 0 };
        row.totalWithVat = money(row.totalWithVat + entry.totalWithVat);
        row.count++;
        periods.set(period, row);
    }

    return res.status(StatusCodes.OK).json(
        customResponse({
            data: {
                byPlant: byPlant.map((r: any) => ({
                    plantId: String(r._id),
                    plantName: r.plant?.name || 'Không xác định',
                    totalWithVat: Number(r.totalWithVat.toFixed(2)),
                    totalAmount: Number(r.totalAmount.toFixed(2)),
                    count: r.count.length,
                })),
                byPeriod: [...periods.values()].sort((a,b) => a.period.localeCompare(b.period)),
            },
            message: 'Lay bao cao chi phi cap phat thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};

type MaterialCostFlowPlantRow = {
    plantId?: string;
    plantName: string;
    purchaseCost: number;
    distributionCost: number;
    totalCost: number;
    purchaseOrderCount: number;
    distributionCount: number;
    purchaseItemCount: number;
    distributionItemCount: number;
    canPurchase: boolean;
    purchaseOrderIds: string[];
    distributionIds: string[];
};

const parseProcurementPlantIds = () =>
    new Set(
        [process.env.PROCUREMENT_PLANT_IDS, process.env.MAIN_PLANT_ID]
            .filter(Boolean)
            .flatMap((value) => String(value).split(','))
            .map((value) => value.trim())
            .filter(Boolean)
    );

const getCostFlowPlantKey = (plantId?: string, plantName?: string) => plantId || `name:${plantName || 'unknown'}`;

const getCostFlowPlantRow = (
    rows: Map<string, MaterialCostFlowPlantRow & { purchaseOrderIdSet: Set<string>; distributionIdSet: Set<string> }>,
    procurementPlantIds: Set<string>,
    plantId?: string,
    plantName = 'Chưa xác định'
) => {
    const key = getCostFlowPlantKey(plantId, plantName);
    const existing = rows.get(key);
    if (existing) {
        if (existing.plantName === 'Chưa xác định' && plantName !== 'Chưa xác định') existing.plantName = plantName;
        return existing;
    }

    const row: MaterialCostFlowPlantRow & { purchaseOrderIdSet: Set<string>; distributionIdSet: Set<string> } = {
        plantId,
        plantName,
        purchaseCost: 0,
        distributionCost: 0,
        totalCost: 0,
        purchaseOrderCount: 0,
        distributionCount: 0,
        purchaseItemCount: 0,
        distributionItemCount: 0,
        canPurchase: Boolean(plantId && procurementPlantIds.has(plantId)),
        purchaseOrderIds: [],
        distributionIds: [],
        purchaseOrderIdSet: new Set<string>(),
        distributionIdSet: new Set<string>(),
    };
    rows.set(key, row);
    return row;
};

const getPurchaseItemPlantName = (order: any, item: any, plantNameById: Map<string, string>) => {
    const plantId = getReportOrderItemPlantId(order, item);
    const sourceItem = getSourcePurchaseRequestItem(order, item);

    return (
        item.plantName || sourceItem?.plantName || (plantId ? plantNameById.get(plantId) : undefined) || 'Chưa xác định'
    );
};

// Purchase report groups by beneficiary. Facility self-purchase must use the buying warehouse instead.
export const getPurchaseCostEntriesByPlant = async (opts: { startDate?: Date; endDate?: Date }) => {
    const filters: MaterialReportFilters = { ...opts, groupBy: 'month' };
    const [purchaseOrders, plants] = await Promise.all([
        getPurchaseOrdersForReport(filters),
        Plant.find({ isDeleted: { $ne: true } }).select('_id name').lean(),
    ]);
    const names = new Map<string, string>(plants.map((p) => [String(p._id), p.name || 'Chưa xác định']));
    return purchaseOrders.flatMap((order) => (order.items as any[]).map((item) => {
        const plantId = getReportOrderItemPlantId(order, item);
        const buyerId = toId(order.plantId) || process.env.MAIN_PLANT_ID;
        return {
            plantId, plantName: getPurchaseItemPlantName(order, item, names),
            buyerId, buyerName: names.get(buyerId || '') || 'Chưa xác định',
            cost: Number(item.net), gross: Number(item.totalWithVat), effectiveDate: new Date(item.effectiveDate),
            missingPrice: !item.isReturn && !item.totalWithVat,
            orderId: String(order._id), materialId: toId(item.materialId), materialName: item.materialName,
            supplierName: getItemSupplierName(item) || order.supplierName || order.supplierId?.name,
            quantity: (item.isReturn ? -1 : 1) * item.quantityReceived * (item.unitsPerPurchase ?? 1),
            unit: item.stockUnit || item.unit,
        };
    }));
};

export const getMaterialCostFlowByPlantReport = async (req: Request, res: Response, next: NextFunction) => {
    const filters = buildReportFilters(req.query);
    const materialIds = await getMaterialIdsForReport(filters);
    const DistributionRecord = (await import('@/models/DistributionRecord')).default;

    const [purchaseOrders, plants] = await Promise.all([
        getPurchaseOrdersForReport(filters, materialIds),
        Plant.find({ isDeleted: { $ne: true } })
            .select('_id name')
            .lean(),
    ]);

    const plantNameById = new Map(plants.map((plant: any) => [String(plant._id), plant.name || 'Chưa xác định']));
    const procurementPlantIds = parseProcurementPlantIds();
    const rows = new Map<
        string,
        MaterialCostFlowPlantRow & { purchaseOrderIdSet: Set<string>; distributionIdSet: Set<string> }
    >();

    purchaseOrders.forEach((order: any) => {
        const orderId = String(order._id);
        getReportOrderItems(order, filters, materialIds).forEach((item: any) => {
            const plantId = getReportOrderItemPlantId(order, item);
            const plantName = getPurchaseItemPlantName(order, item, plantNameById);
            const row = getCostFlowPlantRow(rows, procurementPlantIds, plantId, plantName);
            row.purchaseCost = Number(
                (row.purchaseCost + item.net).toFixed(2)
            );
            row.purchaseItemCount += 1;
            row.purchaseOrderIdSet.add(orderId);
        });
    });

    const distributionMatch: Record<string, any> = {
        isDeleted: { $ne: true },
        status: { $in: ['distributed', 'confirmed'] },
    };
    if (filters.plantId) distributionMatch.toPlantId = new mongoose.Types.ObjectId(filters.plantId);
    Object.assign(distributionMatch, issuePeriodFilter(filters));
    if (materialIds) {
        distributionMatch['items.materialId'] = {
            $in: Array.from(materialIds).map((id) => new mongoose.Types.ObjectId(id)),
        };
    }

    const distributions = await DistributionRecord.find(distributionMatch).populate('toPlantId').lean();
    distributions.forEach((record: any) => {
        const plantId = record.toPlantId?._id ? String(record.toPlantId._id) : undefined;
        const plantName =
            record.toPlantId?.name || (plantId ? plantNameById.get(plantId) : undefined) || 'Chưa xác định';
        const row = getCostFlowPlantRow(rows, procurementPlantIds, plantId, plantName);
        const items = (record.items ?? []).filter((item: any) => {
            if (!materialIds) return true;
            const materialId = toId(item.materialId);
            return Boolean(materialId && materialIds.has(materialId));
        });
        const recordCost = items.reduce(
            (sum: number, item: any) => sum + Number(item.totalWithVat ?? item.totalPrice ?? 0),
            0
        );
        row.distributionCost = Number((row.distributionCost + recordCost).toFixed(2));
        row.distributionItemCount += items.length;
        row.distributionIdSet.add(String(record._id));
    });

    const data = Array.from(rows.values())
        .map((row) => ({
            plantId: row.plantId,
            plantName: row.plantName,
            purchaseCost: Number(row.purchaseCost.toFixed(2)),
            distributionCost: Number(row.distributionCost.toFixed(2)),
            totalCost: money(row.purchaseCost),
            purchaseOrderCount: row.purchaseOrderIdSet.size,
            distributionCount: row.distributionIdSet.size,
            purchaseItemCount: row.purchaseItemCount,
            distributionItemCount: row.distributionItemCount,
            canPurchase: row.canPurchase,
            purchaseOrderIds: Array.from(row.purchaseOrderIdSet),
            distributionIds: Array.from(row.distributionIdSet),
        }))
        .filter((row) => row.purchaseItemCount || row.distributionItemCount)
        .sort((a, b) => b.totalCost - a.totalCost);

    return res.status(StatusCodes.OK).json(
        customResponse({
            data,
            message: 'Lay bao cao dong chi phi vat tu theo co so thanh cong',
            status: StatusCodes.OK,
            success: true,
        })
    );
};



export const exportMaterialReportExcel = async (req: Request, res: Response, next: NextFunction) => {
    const filters = buildReportFilters(req.query);
    const materialIds = await getMaterialIdsForReport(filters);
    const ExcelJS = (await import('exceljs')).default;

    const DistributionRecord = (await import('@/models/DistributionRecord')).default;
    const StockTransaction = (await import('@/models/StockTransaction')).default;

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Hai Dang Ops';
    wb.created = new Date();

    const dateLabel =
        filters.startDate && filters.endDate
            ? `${filters.startDate.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })} - ${filters.endDate.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}`
            : 'Tat ca';

    const styleWorksheet = (ws: any) => {
        ws.views = [{ state: 'frozen', ySplit: 1 }];
        ws.autoFilter = {
            from: { row: 1, column: 1 },
            to: { row: 1, column: ws.columnCount || 1 },
        };
        ws.getRow(1).eachCell((cell: any) => {
            cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
            cell.alignment = { vertical: 'middle', horizontal: 'center' };
        });
        ws.eachRow((row: any) => {
            row.eachCell((cell: any) => {
                cell.border = {
                    top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                    left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                    bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                    right: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                };
            });
        });
    };

    const purchaseOrders = await getPurchaseOrdersForReport(filters, materialIds);


    const purchaseRows = purchaseOrders.map((order: any) => {
        const items = getReportOrderItems(order, filters, materialIds);
        const supplierInfo = getOrderSupplierInfo(order, items);
        const actualTotal = Number(sumItemsAmount(items, 'totalWithVat').toFixed(2));
        const estimatedTotal = estimated(items);
        const refund = refunded(items);
        const netActual = money(actualTotal - refund);

        return {
            code: order.orderCode || '',
            supplier: supplierInfo.supplierName || 'Chua xac dinh',
            requestCodes: (order.purchaseRequestIds ?? [])
                .map((request: any) => request.requestCode)
                .filter(Boolean)
                .join(', '),
            status: order.status,
            orderedAt: order.orderedAt ? reportPeriod(new Date(order.orderedAt), 'day') : '',
            receivedAt: lastReceiptInPeriod(items)?.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }) || '',
            estimatedTotal: Number(estimatedTotal.toFixed(2)),
            actualTotal,
            refund,
            netActual,
            variance: money(actualTotal - estimatedTotal),
            itemCount: items.length,
        };
    });

    const costMap: Record<string, number> = {};
    purchaseOrders.forEach((order: any) => {
        for (const item of order.items) {
            const period = reportPeriod(item.effectiveDate, filters.groupBy);
            costMap[period] = money((costMap[period] || 0) + item.net);
        }
    });

    const txFilter: Record<string, any> = { ...outboundStock };
    if (filters.plantId) txFilter.plantId = new mongoose.Types.ObjectId(filters.plantId);
    if (materialIds)
        txFilter.materialId = { $in: Array.from(materialIds).map((id) => new mongoose.Types.ObjectId(id)) };
    if (filters.startDate || filters.endDate) {
        txFilter.createdAt = {};
        if (filters.startDate) txFilter.createdAt.$gte = filters.startDate;
        if (filters.endDate) txFilter.createdAt.$lte = filters.endDate;
    }

    const topAgg = await StockTransaction.aggregate([
        { $match: txFilter },
        {
            $group: {
                _id: '$materialId',
                totalQty: { $sum: { $abs: '$quantity' } },
                materialName: { $first: '$materialName' },
            },
        },
        { $sort: { totalQty: -1 } },
        { $limit: 50 },
        { $lookup: { from: 'materials', localField: '_id', foreignField: '_id', as: 'material' } },
        { $unwind: { path: '$material', preserveNullAndEmptyArrays: true } },
    ]);

    const distributionMatch: Record<string, any> = {
        isDeleted: { $ne: true },
        status: { $in: ['distributed', 'confirmed'] },
    };
    if (filters.plantId) distributionMatch.toPlantId = new mongoose.Types.ObjectId(filters.plantId);
    Object.assign(distributionMatch, issuePeriodFilter(filters));
    if (materialIds) {
        distributionMatch['items.materialId'] = {
            $in: Array.from(materialIds).map((id) => new mongoose.Types.ObjectId(id)),
        };
    }

    const distributions = await DistributionRecord.find(distributionMatch)
        .populate('fromPlantId')
        .populate('toPlantId')
        .lean();

    const distributionItemFilters = { ...filters, plantId: undefined, supplierId: undefined };
    const distributionRows = distributions.flatMap((record: any) =>
        (record.items ?? [])
            .filter((item: any) => itemMatchesReportFilters(item, distributionItemFilters, materialIds))
            .map((item: any) => ({
                code: record.distributionCode || '',
                type: record.distributionType,
                status: record.status,
                fromPlant: record.fromPlantId?.name || '',
                toPlant: record.toPlantId?.name || '',
                material: item.materialName || '',
                unit: item.unit || '',
                quantity: Number(item.quantityDistributed ?? item.quantity ?? 0),
                totalAmount: Number(item.totalPrice ?? 0),
                totalWithVat: Number(item.totalWithVat ?? item.totalPrice ?? 0),
                createdAt: new Date(record.distributedAt || record.confirmedAt || record.createdAt)
                    .toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }),
            }))
    );

    const supplierMap: Record<string, { supplier: string; count: Set<string>; total: number }> = {};
    purchaseOrders.forEach((order: any) => {
        getReportOrderItems(order, filters, materialIds).forEach((item: any) => {
            const supplierKey =
                toId(item.supplierId) ||
                toId(order.supplierId) ||
                getItemSupplierName(item) ||
                order.supplierName ||
                'unknown';
            if (!supplierMap[supplierKey]) {
                supplierMap[supplierKey] = {
                    supplier:
                        getItemSupplierName(item) || order.supplierName || order.supplierId?.name || 'Chua xac dinh',
                    count: new Set(),
                    total: 0,
                };
            }
            supplierMap[supplierKey].count.add(String(order._id));
            supplierMap[supplierKey].total = Number(
                (supplierMap[supplierKey].total + item.net).toFixed(2)
            );
        });
    });

    const totalPurchaseCost = purchaseRows.reduce((sum, row) => sum + row.actualTotal, 0);
    const totalRefund = purchaseRows.reduce((sum, row) => sum + row.refund, 0);
    const totalDistributionCost = distributionRows.reduce((sum, row) => sum + row.totalWithVat, 0);
    const lowStockMaterials = await getLowStockMaterialsData(req);

    const wsOverview = wb.addWorksheet('Tong quan vat tu');
    wsOverview.columns = [{ width: 34 }, { width: 24 }];
    wsOverview.addRow(['Chi tieu', 'Gia tri']);
    wsOverview.addRow(['Ky bao cao', dateLabel]);
    wsOverview.addRow(['Ngày xuất', new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })]);
    wsOverview.addRow(['Thực nhận theo đơn (có VAT)', money(totalPurchaseCost)]);
    wsOverview.addRow(['Trả nhà cung cấp', money(totalRefund)]);
    wsOverview.addRow(['Mua thuần', money(totalPurchaseCost - totalRefund)]);
    wsOverview.addRow(['Giá trị cấp phát', money(totalDistributionCost)]);
    wsOverview.addRow(['Dòng nhận chưa có giá', purchaseOrders.flatMap((o) => o.items).filter((i) => !i.isReturn && !i.totalWithVat).length]);
    wsOverview.addRow(['Dòng cấp chưa có giá', distributionRows.filter((row: any) => row.quantity > 0 && !row.totalWithVat).length]);
    wsOverview.addRow(['Dòng lịch sử cần đối chiếu', purchaseOrders.flatMap((o) => o.items).filter((i) => i.legacy).length]);
    wsOverview.addRow(['So don mua vat tu', purchaseRows.length]);
    wsOverview.addRow(['So dong cap phat', distributionRows.length]);
    wsOverview.addRow(['Vat tu duoi nguong', lowStockMaterials.length]);
    styleWorksheet(wsOverview);

    const wsCost = wb.addWorksheet('Mua vat tu theo ky');
    wsCost.columns = [
        { header: 'Ky', key: 'period', width: 18 },
        { header: 'Chi phi mua vat tu net', key: 'totalAmount', width: 24, style: { numFmt: '#,##0' } },
    ];
    Object.entries(costMap)
        .sort(([a], [b]) => a.localeCompare(b))
        .forEach(([period, totalAmount]) => {
            wsCost.addRow({ period, totalAmount });
        });
    styleWorksheet(wsCost);

    const wsPurchase = wb.addWorksheet('Mua vat tu');
    wsPurchase.columns = [
        { header: 'Ma PO', key: 'code', width: 18 },
        { header: 'Nha cung cap', key: 'supplier', width: 28 },
        { header: 'Phieu de xuat', key: 'requestCodes', width: 28 },
        { header: 'Trang thai', key: 'status', width: 14 },
        { header: 'Ngay dat', key: 'orderedAt', width: 14 },
        { header: 'Nhận cuối trong kỳ', key: 'receivedAt', width: 21 },
        { header: 'Du tinh', key: 'estimatedTotal', width: 18, style: { numFmt: '#,##0' } },
        { header: 'Thuc te', key: 'actualTotal', width: 18, style: { numFmt: '#,##0' } },
        { header: 'Hoan tra', key: 'refund', width: 18, style: { numFmt: '#,##0' } },
        { header: 'Net', key: 'netActual', width: 18, style: { numFmt: '#,##0' } },
        { header: 'Lech gia', key: 'variance', width: 18, style: { numFmt: '#,##0' } },
        { header: 'So dong VT', key: 'itemCount', width: 12 },
    ];
    purchaseRows.forEach((row) => wsPurchase.addRow(row));
    styleWorksheet(wsPurchase);

    const details = wb.addWorksheet('Nhận và trả NCC');
    details.addRow(['Đơn mua', 'Ngày phát sinh', 'Nghiệp vụ', 'Phiếu trả', 'Vật tư', 'ĐVT mua', 'Số lượng mua / trả',
        'Đơn giá mua', 'VAT %', 'Giá trị có VAT', 'Nhà cung cấp', 'Cơ sở đề xuất', 'Ghi chú',
        'ĐVT tồn', 'Hệ số', 'SL quy đổi (+/−)']);
    for (const order of purchaseOrders) {
        for (const item of order.items) {
            details.addRow([order.orderCode, reportPeriod(item.effectiveDate, 'day'),
                item.isReturn ? 'Trả NCC' : 'Thực nhận', item.reference || '', item.materialName, item.unit,
                item.quantityReceived, item.unitPrice, item.vatRate, item.net,
                getItemSupplierName(item) || order.supplierName || order.supplierId?.name,
                item.plantName || getReportOrderItemPlantId(order, item),
                [item.legacy && 'Dữ liệu cũ cần đối chiếu', !item.unitPrice && 'Thiếu giá'].filter(Boolean).join('; '),
                item.stockUnit || '', item.unitsPerPurchase ?? '',
                item.unitsPerPurchase ? money((item.isReturn ? -1 : 1) * item.quantityReceived * item.unitsPerPurchase) : '']);
        }
    }
    details.columns.forEach((column) => { column.width = 21; });
    styleWorksheet(details);

    const wsDistribution = wb.addWorksheet('Cap phat vat tu');
    wsDistribution.columns = [
        { header: 'Ma phieu', key: 'code', width: 18 },
        { header: 'Loai', key: 'type', width: 18 },
        { header: 'Trang thai', key: 'status', width: 14 },
        { header: 'Tu co so', key: 'fromPlant', width: 20 },
        { header: 'Den co so', key: 'toPlant', width: 20 },
        { header: 'Vat tu', key: 'material', width: 30 },
        { header: 'DVT', key: 'unit', width: 10 },
        { header: 'So luong', key: 'quantity', width: 12 },
        { header: 'Tien hang', key: 'totalAmount', width: 18, style: { numFmt: '#,##0' } },
        { header: 'Tong co VAT', key: 'totalWithVat', width: 18, style: { numFmt: '#,##0' } },
        { header: 'Ngày xuất', key: 'createdAt', width: 14 },
    ];
    distributionRows.forEach((row) => wsDistribution.addRow(row));
    styleWorksheet(wsDistribution);

    const wsTop = wb.addWorksheet('Top tieu hao');
    wsTop.columns = [
        { header: 'STT', key: 'stt', width: 8 },
        { header: 'Ma vat tu', key: 'code', width: 16 },
        { header: 'Ten vat tu', key: 'name', width: 32 },
        { header: 'Nhom', key: 'category', width: 20 },
        { header: 'DVT', key: 'unit', width: 10 },
        { header: 'SL xuat', key: 'qty', width: 14 },
    ];
    topAgg.forEach((row: any, index: number) => {
        wsTop.addRow({
            stt: index + 1,
            code: row.material?.code || '',
            name: row.material?.name || row.materialName || '',
            category: row.material?.category || '',
            unit: row.material?.unit || '',
            qty: row.totalQty,
        });
    });
    styleWorksheet(wsTop);

    const wsSupplier = wb.addWorksheet('Nha cung cap');
    wsSupplier.columns = [
        { header: 'Nha cung cap', key: 'supplier', width: 32 },
        { header: 'So don', key: 'orderCount', width: 12 },
        { header: 'Mua thuần (có VAT)', key: 'total', width: 22, style: { numFmt: '#,##0' } },
    ];
    Object.values(supplierMap)
        .sort((a, b) => b.total - a.total)
        .forEach((row) => wsSupplier.addRow({ supplier: row.supplier, orderCount: row.count.size, total: row.total }));
    styleWorksheet(wsSupplier);

    const buffer = await wb.xlsx.writeBuffer();
    const startStr = req.query.startDate ? String(req.query.startDate).replace(/-/g, '') : 'all';
    const endStr = req.query.endDate ? String(req.query.endDate).replace(/-/g, '') : 'all';
    const filename = `BaoCaoVatTu_${startStr}_${endStr}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(Buffer.from(buffer));
};
