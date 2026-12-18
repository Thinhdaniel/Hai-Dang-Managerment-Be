import { BadRequestError, NotFoundError } from '@/errors/customError';
import Asset from '@/models/Asset';
import User from '@/models/User';
import Transfer from '@/models/Transfer';
import { transferRepository } from '@/repositories/transfer.repository';
import { getPagination, buildPaginatedResponse } from '@/utils/pagination';
import { serializeTransfer } from '@/utils/serializers';
import { pilotPlants, queueFilters, transferActor, transferScope, stringId } from '@/utils/transferWorkflow';
import { sendSerializedItem, sendSerializedList, sendSuccess } from './service.helpers';
import { completeLegacy, createOrder, decideOrder, moveMachines } from './transfer-workflow.service';
import { notifyUser } from './notification.helper';
import { appendWorkflowSystemMessage } from './chat.service';
import { emitToAll } from '@/lib/socket';
import { NextFunction, Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';

const getParamValue = (value: string | string[]) => (Array.isArray(value) ? value[0] : value);
const buildFilter = async (req: Request) => {
    const { query } = req;
    const conditions: Record<string, unknown>[] = [transferScope(req), { isDeleted: { $ne: true } }];
    for (const key of ['assetId', 'fromPlantId', 'toPlantId', 'status']) {
        const v = query[key];
        if (!v) continue;
        if (typeof v !== 'string' || (key !== 'status' && !/^[a-f\d]{24}$/i.test(v)))
            throw new BadRequestError('Bộ lọc không hợp lệ.');
        conditions.push(key === 'assetId' ? { $or: [{ assetId: v }, { assetIds: v }] } : { [key]: v });
    }
    const time = (value: unknown) => {
        const date = new Date(String(value));
        if (!Number.isFinite(+date)) throw new BadRequestError('Ngày lọc không hợp lệ.');
        return date;
    };
    if (query.from) conditions.push({ transferDate: { $gte: time(query.from) } });
    if (query.to) conditions.push({ transferDate: { $lte: time(query.to) } });
    if (query.kind === 'internal' || query.kind === 'external')
        conditions.push({ $expr: { [query.kind === 'internal' ? '$eq' : '$ne']: ['$fromPlantId', '$toPlantId'] } });
    if (query.overdue === 'true')
        conditions.push({
            status: { $in: ['approved', 'pending'] },
            expectedAt: { $lt: new Date() },
            sourceSnapshots: { $elemMatch: { closedAt: null, receivedAt: null } },
        });
    if (query.issue === 'true') conditions.push(queueFilters(transferActor(req)).issue);
    const term = String(query.search || '')
        .trim()
        .slice(0, 120);
    if (term) {
        const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const assetIds = await Asset.find({
            isDeleted: { $ne: true },
            $or: [{ name: regex }, { machineCode: regex }, { serial: regex }, { legacyTagNumber: regex }],
        }).distinct('_id');
        const choices: Record<string, unknown>[] = [
            'reason',
            'note',
            'code',
            'fromArea',
            'toArea',
            'sourceName',
            'destinationName',
            'sourceSnapshots.machineCode',
            'sourceSnapshots.legacyTagNumber',
            'sourceSnapshots.serial',
            'sourceSnapshots.name',
        ].map((key) => ({ [key]: regex }));
        choices.push({ assetId: { $in: assetIds } }, { assetIds: { $in: assetIds } });
        const legacy = /^(?:TRF-(\d{4})-)?([0-9a-f]{4,24})$/i.exec(term);
        if (legacy)
            choices.push({
                code: null,
                $expr: { $regexMatch: { input: { $toString: '$_id' }, regex: legacy[2] + '$', options: 'i' } },
            });
        conditions.push({ $or: choices });
    }
    return conditions;
};

export const getAllTransfers = async (req: Request, res: Response, _next: NextFunction) => {
    const conditions = await buildFilter(req);
    const queues = queueFilters(transferActor(req));
    const key = String(req.query.queue || 'all');
    const selected = Object.hasOwn(queues, key) ? (key as keyof typeof queues) : 'all';
    const { page, limit, skip } = getPagination({ ...req.query, limit: Math.min(200, Number(req.query.limit) || 10) });
    const filter = { $and: [...conditions, queues[selected]] };
    const [counts, items] = await Promise.all([
        Promise.all(
            Object.entries(queues).map(
                async ([name, f]) => [name, await Transfer.countDocuments({ $and: [...conditions, f] })] as const
            )
        ),
        transferRepository.findMany(filter, {
            limit,
            skip,
            sort: selected === 'all' ? '-createdAt -_id' : 'expectedAt -createdAt -_id',
        }),
    ]);
    const totals = Object.fromEntries(counts);
    return sendSuccess(
        res,
        { ...buildPaginatedResponse(items.map(serializeTransfer), totals[selected], page, limit), counts: totals },
        'Danh sách điều chuyển'
    );
};

export const getTransferConfig = async (req: Request, res: Response) => {
    transferScope(req);
    return sendSuccess(res, { version: 2, plants: pilotPlants() }, 'Cấu hình giao nhận');
};

export const getTransferByAsset = async (req: Request, res: Response, _next: NextFunction) => {
    const items = await transferRepository.findByAssetId(getParamValue(req.params.assetId), transferScope(req));
    return sendSerializedList(res, items, serializeTransfer, 'Lịch sử điều chuyển');
};

async function scopedOrder(req: Request, id: string) {
    const item = await transferRepository.findById(id, transferScope(req));
    if (!item) throw new NotFoundError('Không tìm thấy lệnh trong phạm vi cơ sở.');
    return item;
}
export const getTransferById = async (req: Request, res: Response, _next: NextFunction) => {
    return sendSerializedItem(
        res,
        await scopedOrder(req, getParamValue(req.params.id)),
        serializeTransfer,
        'Chi tiết lệnh điều chuyển'
    );
};

const getUserDisplayName = (user: any) => user?.fullname || user?.username || user?.email || '';

const buildTransferUserNames = async (transfer: any) => {
    const ids = [
        stringId(transfer.createdBy),
        stringId(transfer.approvedBy),
        stringId(transfer.completedBy),
        stringId(transfer.cancelledBy),
    ].filter((id) => id && id !== 'undefined');

    if (!ids.length) return {};

    const users = await User.find({ _id: { $in: ids }, isDeleted: { $ne: true } })
        .select('fullname username email')
        .lean();
    const byId = new Map(users.map((user: any) => [String(user._id), getUserDisplayName(user)]));

    return {
        createdByName: byId.get(stringId(transfer.createdBy)) || '',
        approvedByName: byId.get(stringId(transfer.approvedBy)) || '',
        completedByName: byId.get(stringId(transfer.completedBy)) || '',
        cancelledByName: byId.get(stringId(transfer.cancelledBy)) || '',
    };
};

export const exportTransferStockOutXlsx = async (req: Request, res: Response, next: NextFunction) => {
    const transferId = getParamValue(req.params.id);
    const item = await scopedOrder(req, transferId);

    if (!item) throw new NotFoundError('Khong tim thay lenh dieu chuyen');
    if (!['approved', 'completed'].includes(String((item as any).status))) {
        throw new BadRequestError('Chi co the xuat phieu xuat kho cho lenh da duoc duyet hoac da hoan tat');
    }

    const plain = {
        ...serializeTransfer(item),
        eventId: typeof req.query.eventId === 'string' ? req.query.eventId : undefined,
        ...(await buildTransferUserNames(item)),
    };

    if (!Array.isArray(plain.assets) || plain.assets.length === 0) {
        throw new BadRequestError('Lenh dieu chuyen khong co danh sach may de xuat kho');
    }

    const { generateTransferStockOutXlsx } = await import('@/utils/generateTransferStockOutXlsx');
    const buffer = await generateTransferStockOutXlsx(plain);
    const filename = `phieu-xuat-kho-dieu-chuyen-${String(plain.id).slice(-6)}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(StatusCodes.OK).send(buffer);
};

const titles: Record<string, string> = {
    create: 'Có lệnh điều chuyển chờ duyệt',
    approve: 'Đã duyệt điều chuyển',
    reject: 'Đã từ chối điều chuyển',
    cancel: 'Đã hủy điều chuyển',
    complete: 'Đã bàn giao máy',
    dispatch: 'Đã xuất máy, chờ nhận',
    receive: 'Đã nhận máy',
    internal: 'Đã bàn giao nội bộ',
    resolve: 'Đã xử lý chênh lệch',
    report: 'Phát sinh chênh lệch',
    return: 'Đã nhận lại tại nơi đi',
    close_unsent: 'Đã đóng phần chưa xuất',
    install: 'Đã đưa máy vào sử dụng',
};

export async function notifyTransfer(item: any, title: string, message: string, exclude?: string, technical = false) {
    const managers = { role: 'manager', plantId: { $in: [stringId(item.fromPlantId), stringId(item.toPlantId)] } };
    const roles: Record<string, unknown>[] = [managers, { role: { $in: ['admin', 'director'] } }];
    if (technical) roles.push({ role: 'staff', plantId: stringId(item.toPlantId) });
    const users = await User.find({ $or: roles, isDeleted: { $ne: true } })
        .select('_id')
        .lean();
    await Promise.all(
        users
            .filter((u) => stringId(u) !== exclude)
            .map((u) =>
                notifyUser(stringId(u), 'notify:new', {
                    type: 'info',
                    actionType: 'transfer',
                    actionId: stringId(item),
                    title,
                    message,
                })
            )
    );
}

async function broadcast(item: any, actorId: string) {
    const event = item.events?.at(-1);
    if (!event) return;
    const ids = event.assetIds.map(stringId);
    const selected = item.sourceSnapshots.filter((r: any) => ids.includes(stringId(r.assetId)));
    const issues = selected.filter((r: any) => r.issue && !r.issue.resolvedAt);
    const waiting =
        event.action !== 'install' &&
        selected.some((r: any) => (r.finalStatus || r.receiveStatus) === 'awaiting_installation');
    const title = issues.length ? 'Cần đối chiếu giao nhận máy' : titles[event.action];
    const message = [
        item.code || 'Điều chuyển',
        item.sourceName || item.fromPlantId?.name,
        '→',
        item.destinationName || item.toPlantId?.name,
        '·',
        ids.length + ' máy',
        ...issues
            .slice(0, 3)
            .map((r: any) => '· ' + r.machineCode + ': ' + r.issue.reason + ' (' + r.issue.owner + ')'),
        waiting ? '· Có máy chờ lắp' : '',
    ]
        .join(' ')
        .trim();
    emitToAll('asset:updated', { action: 'transfer', changedFields: ['plantId', 'status', 'area', 'floorPos'] });
    await Promise.all([
        notifyTransfer(item, title, message, actorId, waiting),
        appendWorkflowSystemMessage(
            'transfer',
            stringId(item),
            event.actorName + ': ' + title + '. ' + message,
            actorId
        ),
    ]);
}

const mutation =
    (execute: (req: Request, id: string) => Promise<{ id: string; replay?: boolean }>, created = false) =>
    async (req: Request, res: Response, _next: NextFunction) => {
        transferScope(req);
        const result = await execute(req, getParamValue(req.params.id));
        const item = await scopedOrder(req, result.id);
        if (!result.replay)
            void broadcast(item, String(req.userId)).catch((error) =>
                console.error('[Transfer] Không gửi được thông báo', error)
            );
        return sendSerializedItem(
            res,
            item,
            serializeTransfer,
            'Đã lưu lệnh điều chuyển',
            created ? StatusCodes.CREATED : StatusCodes.OK
        );
    };
export const createTransfer = mutation((req) => createOrder(req.body, transferActor(req)), true);
export const approveTransfer = mutation((req, id) => decideOrder(id, 'approve', transferActor(req)));
export const rejectTransfer = mutation((req, id) => decideOrder(id, 'reject', transferActor(req), req.body.reason));
export const cancelTransfer = mutation((req, id) => decideOrder(id, 'cancel', transferActor(req), req.body.reason));
export const completeTransfer = mutation((req, id) => completeLegacy(id, req.body, transferActor(req)));
export const moveTransfer = mutation((req, id) => moveMachines(id, req.body, transferActor(req)));
