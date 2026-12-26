import { BadRequestError } from '@/errors/customError';

export const money = (n: number) => Number(n.toFixed(2));
export const validQuantity = (value: unknown) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0 || money(n) !== n) {
        throw new BadRequestError('Số lượng phải dương và có tối đa 2 chữ số thập phân');
    }
    return n;
};

export const materialDate = (date: Date) => new Date(date.getTime() + 7 * 3600000).toISOString().slice(0, 10);
export const periodRange = (type: 'week' | 'month', now = new Date()) => {
    const [year, month, day] = materialDate(now).split('-').map(Number);
    const midnight = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, -7);
    const monthStart = (offset: number) => midnight(year, month + offset, 1);
    const monday = day - (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7;
    const start = (offset: number) => type === 'week'
        ? midnight(year, month, monday + offset * 7) : monthStart(offset);
    const label = (offset: number) => {
        const [y, m] = materialDate(new Date(start(offset))).split('-');
        return 'tháng ' + m + '/' + y;
    };
    return {
        start: new Date(start(0)), end: new Date(start(1) - 1),
        prevStart: new Date(start(-1)), prevEnd: new Date(start(0) - 1),
        label: type === 'week' ? 'tuần này' : label(0),
        prevLabel: type === 'week' ? 'tuần trước' : label(-1),
    };
};

export const reportBound = (value: unknown, end = false) => {
    if (!value) return undefined;
    const date = new Date(String(value));
    if (!Number.isFinite(date.getTime())) throw new BadRequestError('Ngày báo cáo không hợp lệ');
    return new Date(materialDate(date) + (end ? 'T23:59:59.999' : 'T00:00:00') + '+07:00');
};
export const reportPeriod = (date: Date, group: string) => {
    const day = materialDate(date);
    const year = Number(day.slice(0, 4));
    if (group === 'day') return day;
    if (group === 'quarter') return year + '-Q' + Math.ceil(Number(day.slice(5, 7)) / 3);
    if (group === 'week') {
        const start = new Date(Date.UTC(year, 0, 1));
        const elapsed = (Date.parse(day) - start.getTime()) / 86400000;
        return year + '-W' + String(Math.ceil((elapsed + start.getUTCDay() + 1) / 7)).padStart(2, '0');
    }
    return day.slice(0, 7);
};

export const issueDate = { $ifNull: ['$distributedAt', '$confirmedAt', '$createdAt'] };
export const issuePeriodFilter = ({ startDate, endDate }: { startDate?: Date; endDate?: Date }) => {
    const bounds = [];
    if (startDate) bounds.push({ $gte: [issueDate, startDate] });
    if (endDate) bounds.push({ $lte: [issueDate, endDate] });
    return bounds.length ? { $expr: { $and: bounds } } : {};
};

export const isExpressLine = (order: any, item: any) =>
    item.inventorySkipReason === 'express_dispatch' ||
    (order.status === 'received' && !order.plantId && !order.purchaseRequestIds?.length &&
        !item.materialId && !item.quantityReceived && !item.receipts?.length);

export const receivedQuantity = (order: any, item: any): number => {
    if (item.lineStatus === 'cancelled' || item.receiveStatus === 'cancelled') return 0;
    const known = Number(item.quantityReceived || 0);
    // Old express orders were closed without filling quantityReceived.
    if (!known && order.status === 'received' && (item.quantityReceived == null || isExpressLine(order, item))) {
        return Number(item.quantityOrdered ?? item.quantityRequested ?? 0);
    }
    return known;
};

type Receipt = { quantity: number; at: Date; legacy?: boolean };
export const lineReceipts = (order: any, item: any): Receipt[] => {
    if (!['received', 'partially_received'].includes(order.status)) return [];
    const received = receivedQuantity(order, item);
    if (!received) return [];
    const receipts: Receipt[] = Array.from(item.receipts || []);
    const residual = money(received - receipts.reduce((s, row) => s + row.quantity, 0));
    if (residual > 0) {
        // Never move historical receipts to the date of a later partial delivery.
        receipts.unshift({ quantity: residual, at: new Date(order.receivedAt || order.orderedAt || order.createdAt), legacy: true });
    }
    return receipts;
};

export const appendReceipt = (order: any, item: any, quantity: number, at: Date) => {
    item.receipts = [...lineReceipts(order, item), { quantity, at }];
};

export const lineValue = (item: any, quantity: number) => {
    const base = money(quantity * Number(item.unitPrice || 0));
    return money(base + money(base * Number(item.vatRate || 0) / 100));
};

// Both new and historical returns must refer to exactly one original line.
export const returnLineIndex = (items: any[], row: any): number => {
    const matches = items.flatMap((item, index) => {
        if (item.lineStatus === 'cancelled') return [];
        if (row.sourceItemIndex != null && row.sourceItemIndex !== index) return [];
        if (row.materialId && item.materialId) {
            if (String(item.materialId) !== String(row.materialId)) return [];
        } else if (String(item.materialName || '').trim().toLowerCase() !== String(row.materialName || '').trim().toLowerCase()) return [];
        return [index];
    });
    if (matches.length === 1) return matches[0];
    const precise = matches.filter((index) => {
        const item = items[index];
        return (!row.supplierId || String(row.supplierId) === String(item.supplierId?._id ?? item.supplierId)) &&
            (row.unitPrice == null || row.unitPrice === item.unitPrice) &&
            (row.vatRate == null || row.vatRate === item.vatRate);
    });
    return precise.length === 1 ? precise[0] : -1;
};
