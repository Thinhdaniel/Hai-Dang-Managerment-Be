import { Types } from 'mongoose';
import { BadRequestError } from '@/errors/customError';
import { buildSearchRegex } from '@/utils/search';

export const EPSILON = 1e-9;
export const upcomingLimit = (now: Date) => new Date(now.getTime() + 48 * 3600000);

const resolutionTotalExpression = {
    $add: [
        { $ifNull: ['$quantityReturnedUsable', 0] },
        { $ifNull: ['$quantityReturnedRepair', 0] },
        { $ifNull: ['$quantityReturnedDamaged', 0] },
        { $ifNull: ['$quantityLost', 0] },
        { $ifNull: ['$quantityTransferred', 0] },
    ],
};

export const outstandingExpression = {
    $max: [0, { $subtract: [{ $ifNull: ['$quantityIssued', 0] }, resolutionTotalExpression] }],
};

export const holderKey = {
    $ifNull: ['$recipientId', { name: '$holderName', line: { $ifNull: ['$lineName', ''] } }],
};

const open = { $gt: ['$outstanding', EPSILON] };
const price = { $ifNull: ['$unitPrice', 0] };
const value = { $multiply: ['$outstanding', price] };
const countIf = (condition: object) => ({ $sum: { $cond: [condition, 1, 0] } });

export const custodyTotals = (now: Date) => {
    const overdue = { $and: [open, { $eq: [{ $type: '$dueAt' }, 'date'] }, { $lt: ['$dueAt', now] }] };
    return {
        openAssignments: countIf(open),
        overdueAssignments: countIf(overdue),
        upcomingAssignments: countIf({ $and: [open, { $gte: ['$dueAt', now] }, { $lte: ['$dueAt', upcomingLimit(now)] }] }),
        missingPriceAssignments: countIf({ $and: [open, { $lte: [price, 0] }] }),
        outstandingQuantity: { $sum: '$outstanding' },
        outstandingValue: { $sum: value },
        overdueValue: { $sum: { $cond: [overdue, value, 0] } },
        holders: { $addToSet: { $cond: [open, holderKey, null] } },
    };
};

export const serializeTotals = (stats: any = {}) => ({
    openAssignments: Number(stats.openAssignments || 0),
    overdueAssignments: Number(stats.overdueAssignments || 0),
    upcomingAssignments: Number(stats.upcomingAssignments || 0),
    missingPriceAssignments: Number(stats.missingPriceAssignments || 0),
    outstandingQuantity: Number((stats.outstandingQuantity || 0).toFixed(6)),
    outstandingValue: Number((stats.outstandingValue || 0).toFixed(2)),
    overdueValue: Number((stats.overdueValue || 0).toFixed(2)),
    activeHolderCount: (stats.holders || []).filter(Boolean).length as number,
});

export const assignmentScope = (plantId: string, query: Record<string, unknown>, now: Date) => {
    // Aggregation does not cast string IDs like find() does.
    const filter: Record<string, unknown> = { plantId: new Types.ObjectId(plantId), isDeleted: { $ne: true } };
    for (const key of ['campaignId', 'recipientId', 'materialId']) {
        if (!query[key]) continue;
        if (!Types.ObjectId.isValid(String(query[key]))) throw new BadRequestError('Mã lọc không hợp lệ');
        filter[key] = new Types.ObjectId(String(query[key]));
    }
    if (query.status) filter.status = String(query.status);
    const view = query.view || 'all';
    if (!['all', 'outstanding', 'upcoming', 'overdue', 'unpriced'].includes(String(view))) {
        throw new BadRequestError('Bộ lọc thu hồi không hợp lệ');
    }
    if (view !== 'all' || query.onlyOutstanding === 'true') filter.$expr = { $gt: [outstandingExpression, EPSILON] };
    if (view === 'overdue') filter.dueAt = { $type: 'date', $lt: now };
    if (view === 'upcoming') filter.dueAt = { $gte: now, $lte: upcomingLimit(now) };
    if (view === 'unpriced') filter.$expr = { $and: [filter.$expr, { $lte: [price, 0] }] };
    const regex = buildSearchRegex(query.search, { flexibleWhitespace: true });
    if (regex) filter.$or = [
        'materialCode', 'materialName', 'holderCode', 'holderName', 'department', 'lineName', 'itemCode', 'orderCode',
    ].map((field) => ({ [field]: regex }));
    return filter;
};
