import { BadRequestError } from '@/errors/customError';

export interface KitAllocation {
    borrowingId: string | null;
    quantity: number;
    returned: number;
}

export interface KitLine {
    id: string;
    name: string;
    unit: string;
    expected: number;
    sourceRow?: string;
    note?: string;
    allocations: KitAllocation[];
}

export interface KitReceipt {
    version: number;
    lines: KitLine[];
    receivedAt?: string;
    updatedAt: string;
}

export type KitDraftLine = Omit<KitLine, 'allocations'> & {
    allocations: Omit<KitAllocation, 'returned'>[];
};

export interface KitReturnEntry {
    lineId: string;
    borrowingId: string | null;
    quantity: number;
}

export const kitOutstanding = (kit?: KitReceipt | null) =>
    (kit?.lines ?? []).some((line) => line.allocations.some((allocation) => allocation.quantity > allocation.returned));

export function mergeKitLines(
    previous: KitLine[],
    incoming: KitDraftLine[],
    members: ReadonlyMap<string, string>,
    blockedMembers: ReadonlySet<string>
): KitLine[] {
    const old = new Map(previous.map((line) => [line.id, line]));
    const ids = new Set<string>();
    const hasCount = (line?: KitLine) => line?.allocations.some((a) => a.quantity > 0);
    const locked = (id: string) => members.get(id) !== 'active' || blockedMembers.has(id);
    const invalid = (message: string) => {
        throw new BadRequestError(message);
    };
    const next = incoming.map((line) => {
        if (ids.has(line.id)) invalid('Mã dòng linh kiện bị trùng.');
        ids.add(line.id);
        const prior = old.get(line.id);
        const before = new Map(prior?.allocations.map((a) => [a.borrowingId, a]));
        const used = new Set<string | null>();
        const allocations = line.allocations
            .map((a) => {
                const id = a.borrowingId;
                if (used.has(id)) invalid('Một bộ không được xuất hiện hai lần trên cùng dòng linh kiện.');
                used.add(id);
                if (id && !members.has(id)) invalid('Bộ máy không thuộc lô mượn này.');
                const previous = before.get(id);
                if (id && locked(id) && a.quantity !== (previous?.quantity ?? 0))
                    invalid('Không đổi phân bổ của bộ đã trả hoặc đang có lệnh điều chuyển.');
                const returned = previous?.returned ?? 0;
                if (a.quantity < returned) invalid('Số lượng nhận không được thấp hơn số đã trả.');
                return { ...a, returned };
            })
            .filter((a) => a.quantity > 0);
        for (const a of prior?.allocations ?? []) {
            if (!used.has(a.borrowingId) && (a.returned || (a.borrowingId && locked(a.borrowingId))))
                invalid('Không được bỏ phân bổ đã trả hoặc đang điều chuyển.');
        }
        if (
            prior?.allocations.some((a) => a.returned > 0 || (a.borrowingId !== null && locked(a.borrowingId))) &&
            (prior.name !== line.name || prior.unit !== line.unit)
        ) {
            invalid('Không đổi tên hoặc đơn vị của linh kiện đã trả hoặc đang điều chuyển.');
        }
        if (allocations.reduce((sum, a) => sum + a.quantity, 0) > line.expected)
            invalid('Tổng số nhận vượt số trên biên bản. Kiểm tra lại số lượng hoặc điều chỉnh biên bản.');
        return { ...line, allocations };
    });
    if (previous.some((line) => !ids.has(line.id) && hasCount(line)))
        invalid('Không được xóa dòng đã ghi nhận linh kiện.');
    return next;
}

export function applyKitReturns(lines: KitLine[], entries: KitReturnEntry[], blocked: ReadonlySet<string>): KitLine[] {
    const next = lines.map((line) => ({ ...line, allocations: line.allocations.map((a) => ({ ...a })) }));
    const used = new Set<string>();
    for (const entry of entries) {
        const key = entry.lineId + ':' + entry.borrowingId;
        if (used.has(key)) throw new BadRequestError('Dòng trả linh kiện bị trùng.');
        used.add(key);
        if (entry.borrowingId && blocked.has(entry.borrowingId))
            throw new BadRequestError('Không thể trả linh kiện của bộ đang có lệnh điều chuyển.');
        const a = next
            .find((line) => line.id === entry.lineId)
            ?.allocations.find((x) => x.borrowingId === entry.borrowingId);
        if (!a || entry.quantity <= 0 || entry.quantity > a.quantity - a.returned)
            throw new BadRequestError('Số trả vượt số linh kiện đang giữ.');
        a.returned += entry.quantity;
    }
    return next;
}

export function kitPartsForBorrowing(kit: KitReceipt | undefined | null, borrowingId: string) {
    return (kit?.lines ?? []).flatMap(({ id, name, unit, note, allocations }) => {
        const a = allocations.find((item) => item.borrowingId === borrowingId);
        return a
            ? [{ id, name, unit, note, received: a.quantity, returned: a.returned, onHand: a.quantity - a.returned }]
            : [];
    });
}
