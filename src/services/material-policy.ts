import { BadRequestError } from '@/errors/customError';

export const issuePolicies = {
    consumable: 'Tiêu hao',
    replacement: 'Thay thế',
    recoverable: 'Thu hồi theo mã hàng',
} as const;

type Policy = {
    issuePolicy?: string | null;
    reuseTrackingMode?: string;
    unit?: string;
    purchasePack?: { unit: string; size: number } | null;
};
type PurchaseLine = {
    unit?: string | null;
    stockUnit?: string | null;
    unitsPerPurchase?: number | null;
    quantityInventoried?: number;
};

export const issuePolicyOf = (material: Policy | undefined): keyof typeof issuePolicies => {
    if (material?.reuseTrackingMode && material.reuseTrackingMode !== 'none') return 'recoverable';
    return material?.issuePolicy === 'replacement' ? 'replacement' : 'consumable';
};

export const sameUnit = (a?: string | null, b?: string | null) =>
    a?.trim().normalize().toLowerCase() === b?.trim().normalize().toLowerCase();

export const normalizePolicy = (patch: Policy, current?: Policy) => {
    const merged = { ...current, ...patch };
    if (!merged.unit?.trim()) throw new BadRequestError('Thiếu đơn vị tồn kho');
    if (merged.purchasePack && (sameUnit(merged.purchasePack.unit, merged.unit) ||
        !merged.purchasePack.unit.trim() || !Number.isSafeInteger(merged.purchasePack.size) || merged.purchasePack.size < 1)) {
        throw new BadRequestError('Đơn vị mua phải khác đơn vị tồn. Hệ số quy đổi phải là số nguyên dương.');
    }
    // Older clients only know the tracking mode. Preserve existing replacement policies on ordinary edits.
    const policy = patch.issuePolicy ?? (patch.reuseTrackingMode === 'none' && issuePolicyOf(current) === 'recoverable'
        ? 'consumable' : issuePolicyOf(merged));
    if (policy !== 'recoverable') {
        return { issuePolicy: policy, reuseTrackingMode: 'none', defaultReturnDays: 0, conditionCheckRequired: false };
    }
    return { issuePolicy: policy, reuseTrackingMode: merged.reuseTrackingMode === 'serialized' ? 'serialized' : 'quantity' };
};

// PO quantities, prices and supplier credits always stay in the invoiced unit.
// Freeze the conversion before posting. Never use a later catalog size to reprice an old line.
export const purchaseUnits = (material: Policy, line: PurchaseLine) => {
    const stockUnit = material.unit!;
    if (line.stockUnit && line.unitsPerPurchase) {
        if (!sameUnit(stockUnit, line.stockUnit)) throw new BadRequestError('Đơn vị tồn đã thay đổi, cần đối chiếu lại');
        return { unit: line.unit, stockUnit: line.stockUnit, unitsPerPurchase: line.unitsPerPurchase };
    }
    const pack = material.purchasePack;
    if (line.quantityInventoried && !sameUnit(line.unit, stockUnit)) {
        throw new BadRequestError('Đơn cũ đã nhập tồn khác đơn vị, cần đối chiếu trước khi nhận tiếp');
    }
    if (!line.unit?.trim() && pack) {
        throw new BadRequestError('Thiếu đơn vị mua, cần xác nhận đơn vị trước khi quy đổi');
    }
    const unit = line.unit?.trim() || stockUnit;
    if (sameUnit(unit, stockUnit)) return { unit: stockUnit, stockUnit, unitsPerPurchase: 1 };
    if (pack && sameUnit(unit, pack.unit)) return { unit: pack.unit, stockUnit, unitsPerPurchase: pack.size };
    throw new BadRequestError('Chưa có quy đổi từ ' + unit + ' sang ' + stockUnit + '. Kiểm tra danh mục vật tư.');
};

export const stockQuantity = (line: PurchaseLine, quantity: number) => {
    const size = line.unitsPerPurchase ?? 1;
    const result = Number((quantity * size).toFixed(6));
    if (!Number.isFinite(result) || result <= 0 || (line.stockUnit && !sameUnit(line.unit, line.stockUnit) &&
        !Number.isSafeInteger(result))) {
        throw new BadRequestError('Số lượng quy đổi phải ra số nguyên theo đơn vị tồn');
    }
    return result;
};
