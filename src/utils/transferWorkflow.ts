import type { Request } from 'express';
import { ASSET_STATUS } from '@/constant/assetStatus';
import { BadRequestError, UnAuthorizedError } from '@/errors/customError';
import type { Movement } from '@/validations/transfer.validation';
import { isAssetStatusBlockedForTransfer } from './transferEligibility';

export const stringId = (value: any): string => String(value?._id ?? value ?? '');
export const transferActor = (req: Request) => ({
    global: req.role === 'director' || req.role === 'admin',
    plantId: stringId(req.user?.plantId),
    manager: req.role === 'manager',
    actorId: String(req.userId),
    actorName: req.user?.fullname || req.user?.username || req.user?.email || 'Quản trị viên',
});
export type TransferActor = ReturnType<typeof transferActor>;
export const transferScope = (req: Request) => {
    const actor = transferActor(req);
    if (actor.global) return {};
    if (!actor.plantId || (!actor.manager && req.role !== 'staff'))
        throw new UnAuthorizedError('Không có quyền xem lệnh điều chuyển.');
    return { $or: [{ fromPlantId: actor.plantId }, { toPlantId: actor.plantId }] };
};
export function requireOperator(actor: TransferActor, plantId: unknown) {
    if (!actor.global && !(actor.manager && actor.plantId && actor.plantId === stringId(plantId)))
        throw new UnAuthorizedError('Chỉ quản lý đúng cơ sở mới được xác nhận bước này.');
}
export function transferAssetIds(order: any): string[] {
    return [...new Set<string>([order.assetId, ...(order.assetIds || [])].map(stringId).filter(Boolean))];
}
export function openIds(order: any): string[] {
    return Array.isArray(order.openAssetIds) ? order.openAssetIds.map(stringId) : transferAssetIds(order);
}
// Legacy records have no row locks; their full line set is reserved until completion.
export const openTransferFilter = (ids: readonly unknown[], onlyApproved = false): Record<string, unknown> => ({
    isDeleted: { $ne: true },
    status: { $in: onlyApproved ? ['approved'] : ['pending', 'approved'] },
    $or: [
        { openAssetIds: { $in: ids } },
        { openAssetIds: { $exists: false }, assetId: { $in: ids } },
        { openAssetIds: { $exists: false }, assetIds: { $in: ids } },
    ],
});

export const normalizeArea = (s?: string | null) => s?.trim().replace(/\s+/g, ' ').toLocaleLowerCase('vi') || '';
export function transferProgress(order: any) {
    const rows: any[] = order.sourceSnapshots ?? [];
    const version2 = order.workflowVersion === 2;
    const planned = version2 ? rows.length : transferAssetIds(order).length;
    const sent = version2 ? rows.filter((r) => r.sentAt).length : order.status === 'completed' ? planned : 0;
    const received = version2 ? rows.filter((r) => r.receivedAt).length : order.status === 'completed' ? planned : 0;
    const unsentClosed = rows.filter((r) => r.closedAt && !r.sentAt).length;
    const returned = rows.filter((r) => r.closedAt && r.sentAt).length;
    const issues = rows.filter((r) => r.issue && !r.issue.resolvedAt).length;
    const inTransit = sent - received - returned;
    const waiting = order.status === 'approved' && version2 ? planned - sent - unsentClosed : 0;
    const internal = stringId(order.fromPlantId) === stringId(order.toPlantId);
    let stage = order.status;
    if (order.status === 'approved')
        stage = !version2
            ? 'legacy'
            : issues
              ? 'discrepancy'
              : received
                ? 'partial'
                : inTransit
                  ? 'in_transit'
                  : internal
                    ? 'internal'
                    : 'ready';
    return { planned, sent, received, waiting, returned, unsentClosed, inTransit, issues, stage, internal };
}

export const checkedUsage = (source: string, usage: Movement['lines'][number]['usage'], hasIssue: boolean) => {
    if (!usage) throw new BadRequestError('Chọn tình trạng sử dụng khi nhận máy.');
    if (isAssetStatusBlockedForTransfer(source) || source === ASSET_STATUS.IN_TRANSIT)
        throw new BadRequestError('Máy không đủ điều kiện bàn giao.');
    if (source === ASSET_STATUS.BROKEN || source === ASSET_STATUS.MAINTENANCE) {
        if (usage !== 'preserve')
            throw new BadRequestError('Máy hỏng hoặc đang sửa phải giữ đúng tình trạng kỹ thuật.');
        return source;
    }
    if (usage === 'preserve') throw new BadRequestError('Cần xác nhận trạng thái sau khi nhận.');
    if (hasIssue && usage !== 'inspection' && usage !== 'broken')
        throw new BadRequestError('Máy có chênh lệch phải chờ kiểm tra hoặc ghi nhận hỏng.');
    return usage;
};

export function reconcileParts(
    parts: Array<{ id?: string | null; quantity?: number | null }> | undefined,
    counts: Movement['lines'][number]['parts']
) {
    const byId = new Map((counts || []).map((c) => [c.id, c.actual]));
    if (byId.size !== (counts?.length || 0) || byId.size !== (parts?.length || 0))
        throw new BadRequestError('Cần kiểm đủ từng dòng linh kiện của bộ máy.');
    const checked = (parts || []).map((p) => {
        const actual = byId.get(p.id || '');
        if (actual === undefined) throw new BadRequestError('Linh kiện không khớp với biên bản.');
        return actual;
    });
    return { checked, mismatch: checked.some((value, i) => value !== parts?.[i].quantity) };
}

export function useNewWorkflow(from: string, to: string): boolean {
    const enabled = pilotPlants();
    return enabled.includes('*') || (enabled.includes(from) && enabled.includes(to));
}

export const pilotPlants = () => {
    const ids =
        process.env.TRANSFER_V2_PLANT_IDS?.split(',')
            .map((v) => v.trim())
            .filter(Boolean) ?? [];
    return ids.length
        ? ids
        : ['development', 'test'].includes(process.env.NODE_ENV || '') && !process.env.RENDER
          ? ['*']
          : [];
};

export const queueFilters = (actor: TransferActor) => {
    const dispatch = {
        status: 'approved',
        workflowVersion: 2,
        sourceSnapshots: { $elemMatch: { sentAt: null, closedAt: null } },
    };
    const receive = {
        status: 'approved',
        $or: [
            { workflowVersion: { $ne: 2 } },
            { sourceSnapshots: { $elemMatch: { sentAt: { $ne: null }, receivedAt: null, closedAt: null } } },
        ],
    };
    const issue = {
        status: 'approved',
        sourceSnapshots: { $elemMatch: { issue: { $ne: null }, 'issue.resolvedAt': null } },
    };
    const ownSource = actor.global ? {} : { fromPlantId: actor.plantId };
    const ownTarget = actor.global ? {} : { toPlantId: actor.plantId };
    const todo =
        actor.global || actor.manager
            ? {
                  $or: [
                      { ...ownSource, status: 'pending' },
                      { ...ownSource, ...dispatch },
                      { ...ownTarget, ...receive },
                      { ...ownTarget, ...issue },
                  ],
              }
            : { _id: null };
    return { todo, dispatch, receive, issue, all: {} };
};
