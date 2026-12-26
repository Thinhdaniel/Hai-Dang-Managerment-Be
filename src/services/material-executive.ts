import type { Request, Response } from 'express';
import { BadRequestError } from '@/errors/customError';
import Plant from '@/models/Plant';
import Material from '@/models/Material';
import Distribution from '@/models/DistributionRecord';
import { CAPEX_COST_TYPES, OPEX_COST_TYPES } from '@/constant/materialCostType';
import { toId } from './material-workflow.helpers';
import { getPurchaseOrdersForReport, getReportOrderItemPlantId } from './material.service';
import { issuePeriodFilter, materialDate, reportBound, money } from './material-ledger';
import customResponse from '@/utils/response';

export function comparisonWindow(value: unknown, now = new Date()) {
    const today = materialDate(now);
    const month = value ?? today.slice(0, 7);
    if (typeof month !== 'string' || !/^20\d\d-(0[1-9]|1[0-2])$/.test(month) || month > today.slice(0, 7)) {
        throw new BadRequestError('Chọn tháng báo cáo hợp lệ, không vượt tháng hiện tại.');
    }
    const currentStart = reportBound(month + '-01')!;
    const last = new Date(currentStart.getTime() - 1);
    const previousMonth = materialDate(last).slice(0, 7);
    const startDate = reportBound(previousMonth + '-01')!;
    const partial = month === today.slice(0, 7);
    const [year, number] = month.split('-').map(Number);
    const endDate = partial ? now : new Date(Date.UTC(year, number, 1, -7) - 1);
    // Both months start at midnight in Vietnam. Clamp a longer current month to the previous month end.
    const previousEnd = partial ? new Date(Math.min(+last, +startDate + (+now - +currentStart))) : last;
    return { month, previousMonth, partial, startDate, previousEnd, currentStart, endDate };
}

type Kind = 'received' | 'refund' | 'internal' | 'transfer';
export type CostEntry = {
    date: string;
    previous: boolean;
    kind: Kind;
    reference: string;
    supplier: string;
    plantId: string;
    plant: string;
    sourceId: string;
    source: string;
    team: string;
    materialId: string;
    material: string;
    code: string;
    category: string;
    unit: string;
    quantity: number;
    stockUnit: string;
    stockQuantity: number;
    unitPrice?: number;
    vat?: number;
    amount: number;
    legacy: boolean;
    unpriced: boolean;
};
const totals = () => ({
    received: 0,
    refund: 0,
    net: 0,
    transfer: 0,
    internal: 0,
    issued: 0,
    count: 0,
    unpriced: 0,
    legacy: 0,
});
const pair = () => ({ current: totals(), previous: totals() });
type Pair = ReturnType<typeof pair>;
type Row = Pair & { key: string; name: string; code: string };
function accumulate(row: Pair, entry: CostEntry) {
    const t = entry.previous ? row.previous : row.current;
    t.count++;
    if (entry.unpriced) t.unpriced++;
    if (entry.legacy) t.legacy++;
    t[entry.kind] += Math.round(entry.amount * 100);
}
function finish<T extends Pair>(row: T) {
    for (const t of [row.previous, row.current]) {
        t.net = (t.received - t.refund) / 100;
        t.issued = (t.internal + t.transfer) / 100;
        for (const key of ['received', 'refund', 'transfer', 'internal'] as const) t[key] /= 100;
    }
    return row;
}
export function summarizeCosts(entries: CostEntry[]) {
    const summary = pair();
    const materials = new Map<string, Row>(),
        plants = new Map<string, Row>(),
        teams = new Map<string, Row>();
    const categories = new Map<string, Row>(),
        days = new Map<string, Row>();
    const buyers = new Map<string, Row>();
    for (const entry of entries) {
        const group = (map: Map<string, Row>, key: string, name: string, code = '') => {
            let row = map.get(key);
            if (!row) {
                row = { ...pair(), key, name, code };
                map.set(key, row);
            }
            accumulate(row, entry);
        };
        accumulate(summary, entry);
        group(materials, entry.materialId, entry.material, entry.code);
        group(plants, entry.plantId, entry.plant);
        if (entry.kind === 'received' || entry.kind === 'refund') {
            group(buyers, entry.sourceId, entry.source || 'Chưa rõ nơi mua');
        }
        group(categories, entry.category, entry.category);
        group(days, entry.date.slice(-2), entry.date.slice(-2));
        if (entry.kind === 'internal')
            group(teams, entry.plantId + ':' + entry.team, entry.team || 'Chưa xác định tổ trưởng', entry.plant);
    }
    const rows = (map: Map<string, Row>) => Array.from(map.values(), finish);
    return {
        summary: finish(summary),
        materials: rows(materials),
        plants: rows(plants),
        teams: rows(teams),
        buyers: rows(buyers),
        categories: rows(categories),
        days: rows(days),
    };
}

async function loadCosts(query: Request['query']) {
    const period = comparisonWindow(query.month);
    const { startDate, endDate, previousEnd, currentStart } = period;
    const filter = query.plantId;
    if (filter !== undefined && (typeof filter !== 'string' || !/^[a-f\d]{24}$/i.test(filter))) {
        throw new BadRequestError('Cơ sở không hợp lệ.');
    }
    const [orders, issues, plants] = await Promise.all([
        getPurchaseOrdersForReport({ startDate, endDate, groupBy: 'month' }),
        Distribution.find({
            isDeleted: { $ne: true },
            status: { $in: ['distributed', 'confirmed'] },
            ...issuePeriodFilter({ startDate, endDate }),
        })
            .select(
                'distributionCode distributionType fromPlantId toPlantId holderType holderName targetLine distributedAt confirmedAt createdAt items'
            )
            .lean(),
        Plant.find().select('name isDeleted').sort({ name: 1 }).lean(),
    ]);
    const names = new Map(plants.map((p) => [String(p._id), p.name]));
    if (filter && !names.has(filter)) throw new BadRequestError('Không tìm thấy cơ sở.');
    const ids = new Set<string>();
    for (const doc of [...orders, ...issues])
        for (const item of doc.items) {
            const id = toId(item.materialId);
            if (id && /^[a-f\d]{24}$/i.test(id)) ids.add(id);
        }
    const catalogue = new Map(
        (
            await Material.find({ _id: { $in: [...ids] } })
                .select('code name costType')
                .lean()
        ).map((m) => [String(m._id), m])
    );
    const entries: CostEntry[] = [];
    const add = (
        item: any,
        at: Date,
        kind: Kind,
        plantId: string,
        source: string,
        reference: string,
        quantity: number,
        value: number | null | undefined,
        supplier = '',
        team = '',
        legacy = false
    ) => {
        if ((filter && plantId !== filter) || !(quantity > 0) || (at > previousEnd && at < currentStart)) return;
        const id = toId(item.materialId);
        const record = id ? catalogue.get(id) : undefined;
        const costType = record?.costType;
        const category =
            costType && (OPEX_COST_TYPES as string[]).includes(costType)
                ? 'Vật tư vận hành'
                : costType && (CAPEX_COST_TYPES as string[]).includes(costType)
                  ? 'Công cụ, tài sản'
                  : 'Chưa phân loại';
        const material = record?.name || item.materialName || 'Chưa rõ vật tư';
        const amount = money(value ?? 0);
        const purchase = kind === 'received' || kind === 'refund';
        entries.push({
            date: materialDate(at),
            previous: at < currentStart,
            kind,
            reference,
            supplier,
            plantId,
            plant: names.get(plantId) || 'Chưa rõ cơ sở',
            sourceId: source,
            source: names.get(source) || '',
            team,
            materialId: id || 'unmatched:' + material + ':' + (item.unit || ''),
            material,
            code: record?.code || (id ? '' : 'Chưa khớp mã'),
            category,
            quantity,
            unit: item.unit || '',
            stockQuantity: quantity * (purchase ? (item.unitsPerPurchase ?? 1) : 1),
            stockUnit: (purchase && item.stockUnit) || item.unit || '',
            unitPrice: item.unitPrice,
            vat: item.vatRate,
            amount,
            legacy,
            unpriced: kind !== 'refund' && !amount,
        });
    };
    for (const order of orders)
        for (const item of order.items) {
            add(
                item,
                item.effectiveDate,
                item.isReturn ? 'refund' : 'received',
                getReportOrderItemPlantId(order, item) || '',
                toId(order.plantId) || process.env.MAIN_PLANT_ID || '',
                item.reference ? item.reference + ' / ' + order.orderCode : order.orderCode,
                item.quantityReceived,
                item.isReturn ? item.refund : item.totalWithVat,
                item.supplierName || item.supplierId?.name || order.supplierName || order.supplierId?.name || '',
                '',
                item.legacy
            );
        }
    for (const issue of issues) {
        const internal = issue.distributionType === 'internal_issue';
        const team =
            internal && issue.holderType === 'team' && issue.holderName
                ? [issue.holderName, issue.targetLine].filter(Boolean).join(' · ')
                : '';
        for (const item of issue.items) {
            if (item.fulfillmentStatus === 'not_supplied') continue;
            add(
                item,
                issue.distributedAt ?? issue.confirmedAt ?? issue.createdAt,
                internal ? 'internal' : 'transfer',
                toId(issue.toPlantId) || '',
                toId(issue.fromPlantId) || '',
                issue.distributionCode || String(issue._id),
                item.quantityDistributed ?? item.quantity,
                item.totalWithVat ?? item.totalPrice,
                '',
                team,
                !issue.distributedAt || item.totalWithVat == null
            );
        }
    }
    entries.sort((a, b) => b.date.localeCompare(a.date) || a.reference.localeCompare(b.reference));
    return {
        period,
        scope: filter ? names.get(filter) : 'Tất cả cơ sở',
        options: plants.filter((p) => !p.isDeleted).map((p) => ({ value: String(p._id), label: p.name })),
        ...summarizeCosts(entries),
        entries,
    };
}

export type ExecutiveReport = Awaited<ReturnType<typeof loadCosts>>;
export async function executiveReport(req: Request, res: Response) {
    const data = await loadCosts(req.query);
    if (req.query.format === 'xlsx') {
        const { exportCosts } = await import('../utils/exportExecutiveCosts');
        const file = await exportCosts(data);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="vat-tu-' + data.period.month + '.xlsx"');
        return res.send(file);
    }
    return res
        .status(200)
        .json(customResponse({ data, status: 200, success: true, message: 'Báo cáo điều hành vật tư' }));
}
