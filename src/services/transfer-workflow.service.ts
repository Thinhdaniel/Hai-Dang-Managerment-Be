import { createHash, randomBytes, randomUUID } from 'node:crypto';
import mongoose, { type ClientSession } from 'mongoose';
import type { z } from 'zod';
import { ASSET_STATUS } from '@/constant/assetStatus';
import { resolveBorrowingDirection } from '@/constant/borrowing';
import { BadRequestError, DuplicateError, NotFoundError, UnAuthorizedError } from '@/errors/customError';
import Asset from '@/models/Asset';
import Brand from '@/models/Brand';
import Plant from '@/models/Plant';
import Borrowing from '@/models/Borrowing';
import BorrowingBatch from '@/models/BorrowingBatch';
import Transfer from '@/models/Transfer';
import TransferHistory from '@/models/TransferHistory';
import { kitPartsForBorrowing, type KitReceipt } from '@/utils/borrowingKit';
import { isAssetStatusBlockedForTransfer } from '@/utils/transferEligibility';
import {
    checkedUsage,
    normalizeArea,
    openTransferFilter,
    reconcileParts,
    requireOperator,
    stringId,
    transferAssetIds,
    type TransferActor,
    useNewWorkflow,
} from '@/utils/transferWorkflow';
import type { createTransferSchema, completeTransferSchema, Movement } from '@/validations/transfer.validation';

type Order = InstanceType<typeof Transfer>;
type Row = Order['sourceSnapshots'][number];
type Actor = TransferActor;
type Creation = z.infer<typeof createTransferSchema>;
type Handover = z.infer<typeof completeTransferSchema>;
type Machine = InstanceType<typeof Asset>;
type Change = { id: string; replay?: boolean };
const invalid = (message: string): never => {
    throw new BadRequestError(message);
};
const conflict = (detail = 'Dữ liệu đã thay đổi. Hãy tải lại lệnh trước khi tiếp tục.'): never => {
    throw new DuplicateError(detail);
};
const foundOrder = async (id: string, session: ClientSession) => {
    const order = await Transfer.findOne({ _id: id, isDeleted: { $ne: true } }).session(session);
    if (!order) throw new NotFoundError('Không tìm thấy lệnh điều chuyển.');
    return order;
};

function audit(order: Order, actor: Actor, action: string, ids: string[], details: Record<string, unknown> = {}) {
    order.revision = (order.revision ?? 0) + 1;
    const now = new Date();
    order.set('events', [
        ...(order.events ?? []),
        {
            requestId: randomUUID(),
            action,
            actorId: actor.actorId,
            actorName: actor.actorName,
            assetIds: ids,
            recordedAt: now,
            occurredAt: now,
            ...details,
        },
    ]);
}

async function loadMachines(ids: string[], session: ClientSession, order?: Order, installation = false) {
    const machines = await Asset.find({ _id: { $in: ids }, isDeleted: { $ne: true } }).session(session);
    const byId = new Map(machines.map((m) => [stringId(m), m]));
    if (byId.size !== ids.length) throw new NotFoundError('Có máy không còn trong danh mục.');
    const open = await Transfer.exists({
        ...openTransferFilter(ids),
        ...(order && !installation ? { _id: { $ne: order._id } } : {}),
    }).session(session);
    if (open) conflict('Có máy đang được giữ bởi lệnh điều chuyển khác.');
    for (const machine of machines) {
        if (machine.transferLock && (installation || stringId(machine.transferLock) !== stringId(order)))
            conflict(machine.machineCode + ': đang được giữ bởi lệnh khác.');
        if (!installation && order?.workflowVersion === 2 && !machine.transferLock)
            conflict(machine.machineCode + ': mất liên kết giữ máy.');
        if (
            isAssetStatusBlockedForTransfer(machine.status) &&
            !(order?.workflowVersion === 2 && machine.status === ASSET_STATUS.IN_TRANSIT)
        )
            invalid(machine.machineCode + ': đang cho mượn, vận chuyển, đã trả hoặc thuộc quy trình thanh lý.');
    }
    return ids.map((id) => byId.get(id)!);
}

// The batch revision is also written by kit allocation and return. A concurrent change retries the snapshot.
async function inspectKits(ids: string[], session: ClientSession) {
    const loans = await Borrowing.find({
        assetId: { $in: ids },
        status: { $in: ['draft', 'active'] },
        isDeleted: { $ne: true },
    })
        .select('assetId batchId direction type status')
        .session(session)
        .lean();
    if (loans.some((l) => resolveBorrowingDirection(l.direction, l.type) === 'outbound'))
        invalid('Không thể điều chuyển máy đang nằm trong lô cho đối tác mượn.');
    const active = loans.filter((l) => l.status === 'active' && l.batchId);
    const batchIds = [...new Set(active.map((l) => stringId(l.batchId)))];
    const parts = new Map<
        string,
        {
            batchCode: string;
            borrowingId: string;
            kitParts: { id: string; name: string; unit: string; quantity: number }[];
        }
    >();
    const unallocated: { batchCode: string; name: string; unit: string; quantity: number }[] = [];
    if (!batchIds.length) return { parts, unallocated };
    const filter = { _id: { $in: batchIds }, isDeleted: { $ne: true } };
    const batches = await BorrowingBatch.find(filter).select('code kitReceipt').session(session).lean();
    if (batches.length !== batchIds.length) conflict('Không tìm thấy lô mượn đang quản lý bộ máy.');
    await BorrowingBatch.updateMany(filter, { $inc: { kitWorkflowRevision: 1 } }, { session });
    for (const batch of batches) {
        const kit = batch.kitReceipt as KitReceipt | undefined;
        for (const line of kit?.lines ?? []) {
            const quantity = line.allocations.reduce(
                (sum, a) => sum + (a.borrowingId ? 0 : a.quantity - a.returned),
                0
            );
            if (quantity > 0) unallocated.push({ batchCode: batch.code, name: line.name, unit: line.unit, quantity });
        }
        for (const loan of active.filter((l) => stringId(l.batchId) === stringId(batch))) {
            const id = stringId(loan.assetId);
            if (parts.has(id)) conflict('Một máy có nhiều lô mượn đang mở. Cần đối chiếu trước khi chuyển.');
            const kitParts = kitPartsForBorrowing(kit, stringId(loan))
                .filter((p) => p.onHand > 0)
                .map(({ id, name, unit, onHand }) => ({ id, name, unit, quantity: onHand }));
            parts.set(id, { batchCode: batch.code, borrowingId: stringId(loan), kitParts });
        }
    }
    return { parts, unallocated };
}

const kitSignature = (
    parts?: Array<{ id?: string | null; quantity?: number | null; name?: string | null; unit?: string | null }>
) =>
    JSON.stringify(
        (parts ?? [])
            .map((p) => [p.id, p.quantity, p.name, p.unit])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    );

async function recheck(order: Order, ids: string[], session: ClientSession) {
    const machines = await loadMachines(ids, session, order);
    const { parts } = await inspectKits(ids, session);
    for (const machine of machines) {
        const id = stringId(machine);
        const row = order.sourceSnapshots.find((r) => stringId(r.assetId) === id);
        const hasArrived = Boolean(row?.receivedAt);
        const travelling = Boolean(row?.sentAt && !hasArrived);
        const plant = hasArrived ? order.toPlantId : order.fromPlantId;
        const area = hasArrived ? row?.receiveArea : travelling ? undefined : row?.area;
        const status = hasArrived ? row?.receiveStatus : travelling ? ASSET_STATUS.IN_TRANSIT : row?.status;
        if (
            stringId(machine.plantId) !== stringId(plant) ||
            (row && normalizeArea(area) !== normalizeArea(machine.area)) ||
            (status && status !== machine.status) ||
            (row?.machineCode && row.machineCode !== machine.machineCode) ||
            (row?.ownershipType && row.ownershipType !== machine.ownershipType) ||
            (order.workflowVersion === 2 && (!row || (row.serial ?? '') !== (machine.serial ?? '')))
        )
            conflict(machine.machineCode + ': cơ sở, khu vực, nhận diện hoặc trạng thái khác lúc lập lệnh.');
        if (
            order.workflowVersion === 2 &&
            (row?.borrowingId !== parts.get(id)?.borrowingId ||
                kitSignature(row?.kitParts ?? undefined) !== kitSignature(parts.get(id)?.kitParts))
        )
            conflict(machine.machineCode + ': lô mượn hoặc linh kiện đã thay đổi.');
    }
    return machines;
}

async function reserve(order: Order, ids: string[], session: ClientSession) {
    const result = await Asset.updateMany(
        { _id: { $in: ids }, isDeleted: { $ne: true }, transferLock: { $in: [null, order._id] } },
        { $set: { transferLock: order._id } },
        { session }
    );
    if (result.matchedCount !== ids.length) conflict('Có máy đã được giữ bởi lệnh khác.');
    order.set('openAssetIds', ids);
}

export async function createOrder(input: Creation, actor: Actor): Promise<Change> {
    const ids = [...(input.assetIds ?? []), ...(input.assetId ? [input.assetId] : [])].map((s) => s.toLowerCase());
    const unique = [...new Set(ids)];
    if (
        !unique.length ||
        unique.length > 200 ||
        new Set(input.assetIds?.map((v) => v.toLowerCase())).size !== (input.assetIds?.length ?? 0)
    )
        invalid('Chọn từ 1 đến 200 máy, không lặp mã.');
    return mongoose.connection.transaction(async (session) => {
        const machines = await loadMachines(unique, session);
        const source = stringId(machines[0].plantId);
        requireOperator(actor, source);
        if (machines.some((m) => stringId(m.plantId) !== source)) invalid('Mỗi lệnh chỉ được xuất từ một cơ sở.');
        const destination = input.toPlantId.toLowerCase();
        const names = await Plant.find({ _id: { $in: [source, destination] }, isDeleted: { $ne: true } })
            .select('name')
            .session(session)
            .lean();
        const nameOf = (id: string) => names.find((p) => stringId(p) === id)?.name;
        if (!nameOf(source) || !nameOf(destination)) invalid('Cơ sở đi hoặc đến không còn khả dụng.');
        if (
            source === destination &&
            (!input.toArea || machines.some((m) => normalizeArea(m.area) === normalizeArea(input.toArea)))
        )
            invalid('Chọn khu vực nhận khác vị trí hiện tại của từng máy.');
        const modern = input.workflowVersion === 2;
        if (modern && !useNewWorkflow(source, destination))
            invalid('Tuyến chưa được bật giao nhận theo đợt. Vui lòng tải lại cấu hình.');
        if (modern && !input.purpose) invalid('Chọn mục đích điều chuyển.');
        if (input.expectedAt && Date.parse(input.expectedAt) < Date.parse(input.transferDate))
            invalid('Hạn nhận phải từ ngày dự kiến xuất trở đi.');
        const { parts, unallocated } = await inspectKits(unique, session);
        const brands = await Brand.find({ _id: { $in: machines.map((m) => m.brandId) } })
            .select('name')
            .session(session)
            .lean();
        const areas = [...new Set(machines.map((m) => m.area?.trim()).filter(Boolean))];
        const order = new Transfer({
            ...input,
            workflowVersion: modern ? 2 : 1,
            code:
                'TRF-' +
                new Date(Date.now() + 7 * 3600000).getUTCFullYear() +
                '-' +
                randomBytes(5).toString('hex').toUpperCase(),
            createdBy: actor.actorId,
            fromPlantId: source,
            sourceName: nameOf(source),
            destinationName: nameOf(destination),
            assetId: unique[0],
            assetIds: unique,
            fromArea: areas.length > 1 ? 'Nhiều khu vực' : areas[0],
            unallocated,
            sourceSnapshots: machines.map((m) => ({
                assetId: m._id,
                plantId: m.plantId,
                area: m.area,
                machineCode: m.machineCode,
                name: m.name,
                serial: m.serial,
                legacyTagNumber: m.legacyTagNumber,
                machineType: m.type,
                model: m.model,
                brandName: brands.find((b) => stringId(b) === stringId(m.brandId))?.name,
                ownershipType: m.ownershipType,
                status: m.status,
                floorPos: m.floorPos,
                previousInstallId: stringId(m.pendingInstallTransferId) || undefined,
                ...parts.get(stringId(m)),
            })),
        });
        await reserve(order, unique, session);
        audit(order, actor, 'create', unique);
        await order.save({ session });
        return { id: stringId(order) };
    });
}

export async function decideOrder(
    id: string,
    decision: 'approve' | 'reject' | 'cancel',
    actor: Actor,
    reason?: string
): Promise<Change> {
    return mongoose.connection.transaction(async (session) => {
        const order = await foundOrder(id, session);
        requireOperator(actor, order.fromPlantId);
        if (decision === 'cancel' && !actor.global)
            throw new UnAuthorizedError('Chỉ Giám đốc hoặc Super Admin được hủy lệnh.');
        if (order.status !== 'pending') conflict('Lệnh không còn chờ duyệt.');
        const ids = transferAssetIds(order);
        if (decision === 'approve') {
            await recheck(order, ids, session);
            await reserve(order, ids, session);
            order.set({ status: 'approved', approvedBy: actor.actorId, approvedAt: new Date() });
        } else {
            if (!reason?.trim()) invalid('Cần nhập lý do.');
            order.set(
                decision === 'reject'
                    ? { status: 'rejected', rejectReason: reason }
                    : { status: 'cancelled', cancelReason: reason, cancelledBy: actor.actorId, cancelledAt: new Date() }
            );
            order.set('openAssetIds', []);
            await Asset.updateMany(
                { _id: { $in: ids }, transferLock: order._id },
                { $unset: { transferLock: 1 } },
                { session }
            );
        }
        audit(order, actor, decision, ids, { note: reason });
        await order.save({ session });
        return { id };
    });
}

function history(
    order: Order,
    actor: Actor,
    machine: Machine,
    eventId: string,
    occurredAt: Date,
    area: string,
    status: string,
    row?: Row,
    note?: string
) {
    return {
        machineId: machine._id,
        transferId: order._id,
        eventId,
        occurredAt,
        fromPlantId: order.fromPlantId,
        fromPlant: order.sourceName,
        fromArea: row?.area ?? machine.area,
        toPlantId: order.toPlantId,
        toPlant: order.destinationName,
        toArea: area,
        previousStatus: row?.status ?? machine.status,
        nextStatus: status,
        note: note || order.note,
        createdBy: actor.actorId,
    };
}

function machineUpdate(machine: Machine, actor: Actor, set: Record<string, unknown>, unset: string[] = []) {
    return {
        updateOne: {
            filter: {
                _id: machine._id,
                plantId: machine.plantId,
                status: machine.status,
                transferLock: machine.transferLock ?? null,
                isDeleted: { $ne: true },
            },
            update: {
                $set: { ...set, updatedBy: new mongoose.Types.ObjectId(actor.actorId) },
                $unset: Object.fromEntries(unset.map((k) => [k, 1 as const])),
            },
        },
    };
}

async function applyChanges(
    order: Order,
    session: ClientSession,
    writes: ReturnType<typeof machineUpdate>[],
    records: ReturnType<typeof history>[]
) {
    if (writes.length) {
        const result = await Asset.bulkWrite(writes, { session, ordered: true });
        if (result.matchedCount !== writes.length) conflict();
    }
    if (records.length) await TransferHistory.insertMany(records, { session, ordered: true });
    await order.save({ session });
}

export async function completeLegacy(id: string, input: Handover, actor: Actor): Promise<Change> {
    return mongoose.connection.transaction(async (session) => {
        const order = await foundOrder(id, session);
        requireOperator(actor, order.toPlantId);
        if (order.workflowVersion === 2) invalid('Lệnh mới phải xuất và kiểm nhận từng máy.');
        if (order.status !== 'approved') conflict('Chỉ được bàn giao lệnh đã duyệt.');
        if (order.sourceSnapshots.some((r) => r.kitParts?.length) && !input.kitPartsConfirmed)
            invalid('Cần xác nhận kiểm đủ linh kiện trước khi bàn giao.');
        const ids = transferAssetIds(order);
        const machines = await recheck(order, ids, session);
        if (!order.sourceName || !order.destinationName) {
            const plants = await Plant.find({ _id: { $in: [order.fromPlantId, order.toPlantId] } })
                .select('name')
                .session(session)
                .lean();
            order.sourceName = plants.find((p) => stringId(p) === stringId(order.fromPlantId))?.name;
            order.destinationName = plants.find((p) => stringId(p) === stringId(order.toPlantId))?.name;
        }
        const now = new Date();
        const eventId = randomUUID();
        const records = machines.map((m) =>
            history(
                order,
                actor,
                m,
                eventId,
                now,
                order.toArea || m.area || '',
                m.status,
                order.sourceSnapshots.find((r) => stringId(r.assetId) === stringId(m))
            )
        );
        const writes = machines.map((m) =>
            machineUpdate(
                m,
                actor,
                { plantId: order.toPlantId, lastMovementAt: now, ...(order.toArea ? { area: order.toArea } : {}) },
                ['floorPos', 'transferLock']
            )
        );
        order.set({ ...input, openAssetIds: [], status: 'completed', completedBy: actor.actorId, completedAt: now });
        audit(order, actor, 'complete', ids, {
            person: input.receivedBy,
            images: input.handoverImages,
            requestId: eventId,
        });
        await applyChanges(order, session, writes, records);
        return { id };
    });
}

function verifyAction(order: Order, input: Movement, actor: Actor) {
    const { action, person, note } = input;
    const internal = stringId(order.fromPlantId) === stringId(order.toPlantId);
    const from = ['dispatch', 'return', 'close_unsent'].includes(action);
    requireOperator(actor, from ? order.fromPlantId : order.toPlantId);
    if (action === 'close_unsent' && !actor.global)
        throw new UnAuthorizedError('Chỉ Giám đốc hoặc Super Admin được đóng phần chưa xuất.');
    if (order.workflowVersion !== 2) invalid('Lệnh cũ cần xác minh và bàn giao theo phiên bản cũ.');
    if (
        (internal && ['dispatch', 'receive', 'report', 'return'].includes(action)) ||
        (!internal && action === 'internal')
    )
        invalid('Thao tác không phù hợp với tuyến điều chuyển.');
    if (['dispatch', 'receive', 'internal', 'return'].includes(action) && !person)
        invalid('Nhập họ tên người giao hoặc nhận thực tế.');
    if ((actor.global || ['return', 'resolve', 'close_unsent'].includes(action)) && !note)
        invalid('Cần ghi rõ lý do xử lý hoặc xác nhận thay.');
}

function checkDate(input: Movement, now: Date) {
    const occurredAt = input.occurredAt ? new Date(input.occurredAt) : now;
    if (+occurredAt > +now + 60000) invalid('Thời gian thực tế không được ở tương lai.');
    if (+occurredAt < +now - 5 * 60000 && !input.note) invalid('Nhập bù cần ghi rõ lý do.');
    return occurredAt;
}

async function installMachines(order: Order, ids: string[], actor: Actor, session: ClientSession, occurredAt: Date) {
    const machines = await loadMachines(ids, session, order, true);
    return machines.map((m) => {
        const row = order.sourceSnapshots.find((r) => stringId(r.assetId) === stringId(m));
        if (
            !row?.receivedAt ||
            +occurredAt < +row.receivedAt ||
            (row.issue && !row.issue.resolvedAt) ||
            stringId(m.pendingInstallTransferId) !== stringId(order) ||
            m.status !== ASSET_STATUS.AWAITING_INSTALLATION ||
            stringId(m.plantId) !== stringId(order.toPlantId)
        )
            throw new DuplicateError(m.machineCode + ': không còn chờ lắp theo lệnh này.');
        row.installedAt = occurredAt;
        return machineUpdate(
            m,
            actor,
            { status: ASSET_STATUS.ACTIVE, installedAt: occurredAt, installedBy: actor.actorId },
            ['pendingInstallTransferId']
        );
    });
}

export async function moveMachines(id: string, input: Movement, actor: Actor): Promise<Change> {
    const { action, lines, requestId, person, note, carrier, images } = input;
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return mongoose.connection.transaction(async (session) => {
        const order = await foundOrder(id, session);
        verifyAction(order, input, actor);
        const previous = order.events?.find((e) => e.requestId === requestId);
        if (previous) {
            if (previous.digest !== digest || stringId(previous.actorId) !== actor.actorId)
                conflict('Mã thao tác đã được dùng với dữ liệu khác.');
            return { id, replay: true };
        }
        if (order.revision !== input.revision) conflict();
        if (order.status !== 'approved' && !(action === 'install' && order.status === 'completed'))
            conflict('Lệnh không còn ở bước này.');
        const ids = lines.map((l) => l.assetId);
        const rows = new Map(order.sourceSnapshots.map((r) => [stringId(r.assetId), r]));
        if (!ids.every((key) => rows.has(key)) || new Set(ids).size !== ids.length)
            invalid('Có máy ngoài lệnh hoặc bị lặp.');
        const now = new Date();
        const occurredAt = checkDate(input, now);
        if (action === 'install') {
            const writes = await installMachines(order, ids, actor, session, occurredAt);
            audit(order, actor, action, ids, { requestId, digest, occurredAt, images, note });
            await applyChanges(order, session, writes, []);
            return { id };
        }
        const machines = await recheck(order, ids, session);
        const records: ReturnType<typeof history>[] = [];
        const writes: ReturnType<typeof machineUpdate>[] = [];
        const results: Record<string, unknown>[] = [];
        for (const [i, line] of lines.entries()) {
            const row = rows.get(line.assetId)!;
            const m = machines[i];
            const error = (reason: string): never => invalid(m.machineCode + ': ' + reason);
            const hasIssue = Boolean(row.issue && !row.issue.resolvedAt);
            const open = order.openAssetIds?.some((a) => stringId(a) === line.assetId);
            if (!open || row.closedAt) conflict(m.machineCode + ': máy đã được xử lý.');
            if (row.sentAt && +occurredAt < +row.sentAt) error('thời gian xử lý không thể trước lúc xuất.');
            if (row.receivedAt && +occurredAt < +row.receivedAt) error('thời gian xử lý không thể trước lúc nhận.');
            if (line.issue && +new Date(line.issue.dueAt) < +occurredAt)
                error('hạn xử lý phải sau thời điểm phát hiện.');
            if (line.issue && !['report', 'internal', 'receive'].includes(action))
                error('không thể khai chênh lệch ở bước này.');
            const set: Record<string, unknown> = {};
            const unset: string[] = [];
            const result: Record<string, unknown> = { assetId: line.assetId, check: line.check ?? 'manual' };
            if (action === 'close_unsent' && !order.sourceSnapshots.some((r) => r.sentAt))
                invalid('Chỉ được đóng phần còn lại sau khi đã xuất ít nhất một máy.');
            if (action === 'dispatch' || action === 'close_unsent') {
                if (row.sentAt || row.receivedAt) error('máy đã xuất.');
                if (action === 'close_unsent') {
                    row.closedAt = now;
                    unset.push('transferLock');
                } else {
                    if (m.status === ASSET_STATUS.IN_TRANSIT) error('máy đã lên đường.');
                    row.sentAt = occurredAt;
                    set.status = ASSET_STATUS.IN_TRANSIT;
                    set.lastMovementAt = now;
                    unset.push('area', 'floorPos', 'pendingInstallTransferId');
                }
            } else if (action === 'return' || action === 'report') {
                if (!row.sentAt || row.receivedAt) error('máy không ở trên đường.');
                if (action === 'report') {
                    if (hasIssue || !line.issue) error('cần một nội dung chênh lệch mới.');
                    row.set('issue', line.issue);
                    result.issue = line.issue;
                } else {
                    if (!line.area) error('nhập điểm thực nhận lại tại cơ sở đi.');
                    row.closedAt = now;
                    if (row.issue)
                        Object.assign(row.issue, {
                            resolvedAt: now,
                            resolvedBy: actor.actorId,
                            resolution: 'return',
                            resolutionNote: note,
                        });
                    Object.assign(set, { status: row.status, area: line.area, lastMovementAt: now });
                    if (row.previousInstallId) set.pendingInstallTransferId = row.previousInstallId;
                    unset.push('transferLock', 'floorPos');
                    result.area = line.area;
                }
            } else {
                const resolve = action === 'resolve';
                if (resolve) {
                    if (!hasIssue || !row.receivedAt) error('chỉ xử lý chênh lệch sau khi đã nhận thân máy.');
                } else if (row.receivedAt || (action === 'internal' ? !!row.sentAt : !row.sentAt)) {
                    error('máy chưa xuất hoặc đã được nhận.');
                }
                const { checked, mismatch } = reconcileParts(row.kitParts ?? undefined, line.parts);
                if (!resolve && mismatch && !line.issue) error('số thực nhận khác biên bản, cần khai chênh lệch.');
                if (resolve && mismatch && !actor.global)
                    error('chỉ Giám đốc hoặc Super Admin được xác nhận kết quả còn thiếu.');
                const usage = checkedUsage(row.status || '', line.usage, !!line.issue || mismatch);
                const area = resolve ? row.receiveArea : line.area;
                if (!area) error('ghi rõ khu vực thực nhận.');
                if (action === 'internal' && normalizeArea(area) === normalizeArea(row.area))
                    error('khu vực nhận trùng điểm xuất.');
                for (const [index, part] of (row.kitParts ?? []).entries()) {
                    if (resolve) part.final = checked[index];
                    else part.actual = checked[index];
                }
                if (resolve) {
                    row.finalStatus = usage;
                } else {
                    if (action === 'internal') row.sentAt = occurredAt;
                    row.receivedAt = occurredAt;
                    row.receiveArea = area;
                    row.receiveStatus = usage;
                    row.receivedBy = person;
                    Object.assign(set, { plantId: order.toPlantId, area, lastMovementAt: now });
                    unset.push('floorPos');
                    records.push(history(order, actor, m, requestId, occurredAt, area!, usage, row, note));
                }
                if (line.issue) row.set('issue', line.issue);
                else {
                    if (row.issue)
                        Object.assign(row.issue, {
                            resolvedAt: now,
                            resolvedBy: actor.actorId,
                            resolution: resolve ? (mismatch ? 'exception' : 'reconciled') : 'received',
                            resolutionNote: note,
                        });
                    unset.push('transferLock');
                }
                set.status = usage;
                if (usage === ASSET_STATUS.AWAITING_INSTALLATION) set.pendingInstallTransferId = order._id;
                else unset.push('pendingInstallTransferId');
                if (usage === ASSET_STATUS.ACTIVE)
                    Object.assign(set, { installedAt: occurredAt, installedBy: actor.actorId });
                else unset.push('installedAt', 'installedBy');
                Object.assign(result, { area, usage, parts: line.parts, issue: line.issue });
            }
            results.push(result);
            if (action !== 'report') writes.push(machineUpdate(m, actor, set, unset));
        }
        const remaining = order.sourceSnapshots.filter(
            (r) => !r.closedAt && (!r.receivedAt || (r.issue && !r.issue.resolvedAt))
        );
        order.set(
            'openAssetIds',
            remaining.map((r) => r.assetId)
        );
        if (action === 'receive' || action === 'internal') order.receivedBy = person;
        if (!remaining.length) order.set({ status: 'completed', completedBy: actor.actorId, completedAt: now });
        audit(order, actor, action, ids, { requestId, digest, person, carrier, note, occurredAt, images, results });
        await applyChanges(order, session, writes, records);
        return { id };
    });
}
