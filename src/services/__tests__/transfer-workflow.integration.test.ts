import assert from 'node:assert/strict';
import { before, after, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import Asset from '@/models/Asset';
import Plant from '@/models/Plant';
import Brand from '@/models/Brand';
import Transfer from '@/models/Transfer';
import Borrowing from '@/models/Borrowing';
import BorrowingBatch from '@/models/BorrowingBatch';
import TransferHistory from '@/models/TransferHistory';
import { ASSET_STATUS as S } from '@/constant/assetStatus';
import { createOrder, moveMachines, decideOrder, completeLegacy } from '../transfer-workflow.service';
import { movementSchema, type Movement } from '@/validations/transfer.validation';
import { transferProgress, openTransferFilter, queueFilters, transferScope } from '@/utils/transferWorkflow';
import { serializeTransfer } from '@/utils/serializers';

let db: MongoMemoryReplSet;
const oid = () => new mongoose.Types.ObjectId();
const from = oid(),
    to = oid(),
    third = oid(),
    brand = oid();
const manager = (plant: mongoose.Types.ObjectId) => ({
    actorId: String(oid()),
    actorName: 'Quản lý',
    plantId: String(plant),
    manager: true,
    global: false,
});
const sender = manager(from),
    receiver = manager(to),
    other = manager(third),
    director = { ...manager(third), global: true, manager: false };
before(async () => {
    process.env.TRANSFER_V2_PLANT_IDS = [from, to].join(',');
    db = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    await mongoose.connect(db.getUri('transfer_regression'));
    await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
    await Plant.collection.insertMany([
        { _id: from, code: 'PS', name: 'Phú Sơn' },
        { _id: to, code: 'CS1', name: 'Hải Đăng 1' },
        { _id: third, code: 'CS2', name: 'Khác' },
    ]);
    await Brand.collection.insertOne({ _id: brand, name: 'Nhãn hiệu' });
});
after(async () => {
    await mongoose.disconnect();
    if (db) await db.stop();
});
beforeEach(async () => {
    for (const m of [Asset, Transfer, TransferHistory, Borrowing, BorrowingBatch]) await m.collection.deleteMany({});
});
async function seed(n: number, statuses: S[] = []) {
    const docs = await Asset.insertMany(
        Array.from({ length: n }, (_, i) => ({
            machineCode: 'M-' + i,
            name: 'Máy ' + i,
            serial: 'SN' + i,
            type: 'Máy may',
            model: 'Model',
            brandId: brand,
            plantId: from,
            area: 'Kho',
            floorPos: { x: 50, y: 40 },
            status: statuses[i] ?? S.STORAGE,
        }))
    );
    return docs.map((m) => String(m._id));
}
const form = (assetIds: string[], internal = false) => ({
    assetIds,
    toPlantId: String(internal ? from : to),
    toArea: 'CM4',
    purpose: 'production' as const,
    workflowVersion: 2 as const,
    reason: 'Cấp máy',
    transferDate: new Date().toISOString(),
});
async function approved(ids: string[], internal = false) {
    const { id } = await createOrder(form(ids, internal), sender);
    await decideOrder(id, 'approve', sender);
    return id;
}
function command(
    action: Movement['action'],
    revision: number,
    ids: string[],
    options: Partial<Movement> = {}
): Movement {
    return movementSchema.parse({
        action,
        revision,
        requestId: randomUUID(),
        person: 'Người thực nhận',
        lines: ids.map((assetId) => ({
            assetId,
            ...(['internal', 'receive'].includes(action) ? { area: 'CM4', usage: 'active' } : {}),
        })),
        ...options,
    });
}
const read = async (id: string) => (await Transfer.findById(id).lean())!;
const machine = async (id: string) => (await Asset.findById(id).lean())!;
test('giữ máy, kiểm quyền hai đầu, chặn duyệt sai và hủy lệnh đã duyệt', async () => {
    const ids = await seed(2);
    const result = await Promise.allSettled([createOrder(form(ids), sender), createOrder(form([ids[1]]), sender)]);
    assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1);
    const id = String((await Transfer.findOne())!._id);
    assert.equal((await machine(ids[1])).status, 'storage');
    await assert.rejects(decideOrder(id, 'approve', receiver));
    await assert.rejects(decideOrder(id, 'cancel', sender, 'nhầm'));
    await decideOrder(id, 'cancel', director, 'sửa danh sách');
    assert.equal(await Asset.countDocuments({ transferLock: { $ne: null } }), 0);
    const next = await approved(ids);
    await assert.rejects(decideOrder(next, 'cancel', director, 'nhầm'));
    await assert.rejects(completeLegacy(next, { receivedBy: 'Người nhận' }, receiver));
    await assert.rejects(moveMachines(next, command('dispatch', 2, ids), receiver));
    await assert.rejects(moveMachines(next, command('dispatch', 2, ids), director));
    await assert.rejects(moveMachines(next, command('dispatch', 2, ids), other));
    assert.throws(() => transferScope({ role: 'manager', user: {} } as any));
    assert.equal(await Transfer.countDocuments(transferScope({ role: 'manager', user: { plantId: third } } as any)), 0);
    assert.equal(await Asset.countDocuments({ status: S.STORAGE }), 2);
});
test('xuất 4/5 rồi 5/5, nhận 4, giữ đúng 1 dòng, gửi lại an toàn, lắp riêng', async () => {
    const ids = await seed(5, [S.STORAGE, S.ACTIVE, S.BROKEN, S.MAINTENANCE]);
    const id = await approved(ids);
    const head = ids.slice(0, 4),
        tail = ids.slice(4);
    await moveMachines(id, command('dispatch', 2, head), sender);
    let p = transferProgress(await read(id));
    assert.deepEqual([p.sent, p.waiting, p.inTransit], [4, 1, 4]);
    assert.equal(await Asset.countDocuments({ status: S.IN_TRANSIT }), 4);
    assert.equal((await machine(ids[0])).floorPos, undefined);
    assert.equal((await machine(ids[4])).status, S.STORAGE);
    await moveMachines(id, command('dispatch', 3, tail), sender);
    const receive = command('receive', 4, head, {
        lines: head.map((assetId, i) => ({
            assetId,
            area: i === 1 ? 'Kho' : 'CM4',
            usage: i === 0 ? 'active' : i === 1 ? 'storage' : 'preserve',
        })),
    });
    await assert.rejects(moveMachines(id, command('receive', 4, head), receiver));
    await assert.rejects(moveMachines(id, receive, sender));
    await assert.rejects(moveMachines(id, receive, other));
    await assert.rejects(
        moveMachines(id, { ...receive, occurredAt: '2024-01-01T00:00:00Z', note: 'nhập bù' }, receiver)
    );
    const results = await Promise.all([moveMachines(id, receive, receiver), moveMachines(id, receive, receiver)]);
    assert.equal(results.filter((r) => r.replay).length, 1);
    await assert.rejects(moveMachines(id, { ...receive, note: 'khác' }, receiver));
    assert.equal(await TransferHistory.countDocuments({ transferId: id }), 4);
    p = transferProgress(await read(id));
    assert.deepEqual([p.sent, p.received, p.inTransit, p.waiting], [5, 4, 1, 0]);
    assert.equal(await Transfer.countDocuments(openTransferFilter(head)), 0);
    assert.equal(await Transfer.countDocuments(openTransferFilter(tail)), 1);
    assert.equal(await Asset.countDocuments({ plantId: to }), 4);
    assert.equal(await Asset.countDocuments({ plantId: from, status: { $ne: S.IN_TRANSIT } }), 0);
    assert.equal(await Transfer.countDocuments(queueFilters(receiver).receive), 1);
    assert.equal(await Transfer.countDocuments(queueFilters(sender).todo), 0);
    assert.equal((await machine(ids[2])).status, S.BROKEN);
    const final = command('receive', 5, tail, {
        lines: [{ assetId: tail[0], area: 'CM4', usage: 'awaiting_installation' }],
    });
    const competing = await Promise.allSettled([
        moveMachines(id, final, receiver),
        moveMachines(id, { ...final, requestId: randomUUID() }, receiver),
    ]);
    assert.equal(competing.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal((await read(id)).status, 'completed');
    assert.equal((await machine(tail[0])).status, S.AWAITING_INSTALLATION);
    await moveMachines(id, command('install', 6, tail), receiver);
    assert.equal((await machine(tail[0])).status, S.ACTIVE);
    assert.equal((await read(id)).sourceSnapshots[4].receiveStatus, 'awaiting_installation');
    assert.equal(await TransferHistory.countDocuments(), 5);
    assert.equal(serializeTransfer(await read(id)).progress.received, 5);
});

test('hai bộ Hoa Lợi Đạt, thiếu một phễu, đối chiếu xong không ghi nhận thân máy lần hai', async () => {
    const ids = await seed(2, [S.BORROWING, S.BORROWING]);
    await Asset.updateMany({}, { $set: { ownershipType: 'partner_borrowed' } });
    const batchId = oid();
    const loans = ids.map((key) => ({
        _id: oid(),
        assetId: new mongoose.Types.ObjectId(key),
        batchId,
        direction: 'inbound',
        status: 'active',
        type: 'external',
    }));
    await Borrowing.collection.insertMany(loans);
    const lines = [
        {
            id: 'pheu',
            name: 'Phễu',
            unit: 'cái',
            allocations: [
                ...loans.map((l) => ({ borrowingId: String(l._id), quantity: 8, returned: 0 })),
                { borrowingId: null, quantity: 2, returned: 0 },
            ],
        },
    ];
    await BorrowingBatch.collection.insertOne({ _id: batchId, code: 'HLĐ', kitReceipt: { lines } });
    const id = await approved(ids);
    assert.equal((await read(id)).unallocated?.[0].quantity, 2);
    await moveMachines(id, command('dispatch', 2, ids), sender);
    const issue = { reason: 'Thiếu 1 phễu', owner: 'Kho', dueAt: new Date(Date.now() + 86400000).toISOString() };
    const input = command('receive', 3, ids, {
        lines: ids.map((assetId, i) => ({
            assetId,
            area: 'CM4',
            usage: i ? 'inspection' : 'active',
            issue: i ? issue : undefined,
            parts: [{ id: 'pheu', actual: i ? 7 : 8 }],
        })),
    });
    await assert.rejects(
        moveMachines(id, { ...input, lines: input.lines.map((l) => ({ ...l, issue: undefined })) }, receiver)
    );
    await assert.rejects(
        moveMachines(id, { ...input, lines: input.lines.map((l) => ({ ...l, usage: 'active' })) }, receiver)
    );
    await moveMachines(id, input, receiver);
    const doc = await read(id);
    assert.deepEqual([doc.status, transferProgress(doc).received, transferProgress(doc).issues], ['approved', 2, 1]);
    assert.equal((await machine(ids[1])).status, S.INSPECTION);
    assert.equal((await machine(ids[1])).ownershipType, 'partner_borrowed');
    assert.equal(await Transfer.countDocuments(queueFilters(receiver).issue), 1);
    assert.equal(await Transfer.countDocuments(queueFilters(receiver).receive), 0);
    const fixed = command('resolve', 4, ids, {
        note: 'Đã nhận bổ sung',
        lines: [{ assetId: ids[1], parts: [{ id: 'pheu', actual: 8 }], usage: 'storage' }],
    });
    await moveMachines(id, fixed, receiver);
    const updated = await read(id);
    assert.equal(updated.status, 'completed');
    const part = updated.sourceSnapshots[1].kitParts?.[0];
    assert.deepEqual([part?.quantity, part?.actual, part?.final], [8, 7, 8]);
    assert.equal(await Asset.countDocuments({ transferLock: { $ne: null } }), 0);
    assert.equal(await TransferHistory.countDocuments(), 2);
    assert.deepEqual((await BorrowingBatch.collection.findOne({ _id: batchId }))?.kitReceipt.lines, lines);
});

test('bàn giao nội bộ 200 máy, lỗi ghi lịch sử rollback toàn bộ, không nhận cùng khu', async () => {
    const ids = await seed(200);
    const id = await approved(ids, true);
    await assert.rejects(moveMachines(id, command('dispatch', 2, ids), sender));
    await assert.rejects(
        moveMachines(
            id,
            command('internal', 2, ids, { lines: [{ assetId: ids[0], area: ' kho ', usage: 'active' }] }),
            sender
        )
    );
    const body = command('internal', 2, ids);
    const original = TransferHistory.insertMany;
    try {
        TransferHistory.insertMany = (async () => {
            throw new Error('Giả lập lỗi ghi');
        }) as typeof original;
        await assert.rejects(moveMachines(id, body, sender), /Giả lập lỗi ghi/);
    } finally {
        TransferHistory.insertMany = original;
    }
    assert.equal(await Asset.countDocuments({ status: S.STORAGE, area: 'Kho' }), 200);
    assert.equal((await read(id)).revision, 2);
    await moveMachines(id, body, sender);
    assert.equal(await Asset.countDocuments({ status: S.ACTIVE, area: 'CM4' }), 200);
    assert.equal(await TransferHistory.countDocuments({ transferId: id }), 200);
    assert.equal((await read(id)).status, 'completed');
});
test('báo chưa đến không tự nhận, hoàn về và đóng phần chưa giao có lý do', async () => {
    const ids = await seed(2);
    const id = await approved(ids);
    await moveMachines(id, command('dispatch', 2, [ids[0]]), sender);
    await moveMachines(
        id,
        command('report', 3, [], {
            lines: [
                {
                    assetId: ids[0],
                    issue: {
                        reason: 'Chưa thấy máy',
                        owner: 'Kho',
                        dueAt: new Date(Date.now() + 86400000).toISOString(),
                    },
                },
            ],
        }),
        receiver
    );
    assert.equal((await machine(ids[0])).status, S.IN_TRANSIT);
    await moveMachines(
        id,
        command('return', 4, [], { lines: [{ assetId: ids[0], area: 'Kho' }], note: 'Xe đã quay lại' }),
        sender
    );
    await assert.rejects(moveMachines(id, command('close_unsent', 5, [ids[1]], { note: 'không gửi' }), sender));
    await moveMachines(id, command('close_unsent', 5, [ids[1]], { note: 'không gửi' }), director);
    const p = transferProgress(await read(id));
    assert.deepEqual([p.returned, p.unsentClosed, p.received, p.inTransit, p.issues], [1, 1, 0, 0, 0]);
    assert.equal(await Asset.countDocuments({ plantId: from, status: S.STORAGE, transferLock: null }), 2);
});

test('khóa cũ và xác nhận lệnh cũ không bịa giờ xuất, chặn máy thuộc lô cho mượn', async () => {
    const ids = await seed(2);
    const order = await Transfer.create({
        assetId: ids[0],
        assetIds: ids,
        fromPlantId: from,
        toPlantId: to,
        status: 'approved',
        transferDate: new Date(),
        reason: 'Cũ',
    });
    assert.equal(transferProgress(order).stage, 'legacy');
    await assert.rejects(createOrder(form([ids[1]]), sender));
    await assert.rejects(completeLegacy(String(order._id), { receivedBy: 'Kho' }, other));
    await completeLegacy(String(order._id), { receivedBy: 'Kho' }, receiver);
    assert.equal(await Asset.countDocuments({ plantId: to, status: S.STORAGE }), 2);
    await Borrowing.collection.insertOne({
        assetId: new mongoose.Types.ObjectId(ids[0]),
        status: 'draft',
        direction: 'outbound',
    });
    await assert.rejects(createOrder({ ...form(ids), toPlantId: String(from) }, receiver));
});

test('từ chối dữ liệu máy đổi ngoài lệnh, bỏ sót máy, lệnh sai tuyến và dòng trùng', async () => {
    const ids = await seed(3);
    await assert.rejects(createOrder({ ...form(ids), toPlantId: String(third) }, sender));
    await assert.rejects(createOrder(form([ids[0], ids[0]]), sender));
    const id = await approved(ids.slice(0, 2));
    await assert.rejects(moveMachines(id, command('dispatch', 2, ids), sender));
    await Asset.findByIdAndUpdate(ids[1], { $set: { area: 'CM9' } });
    await assert.rejects(moveMachines(id, command('dispatch', 2, ids.slice(0, 2)), sender));
    assert.equal(await Asset.countDocuments({ status: S.STORAGE }), 3);
    assert.throws(() => command('dispatch', 2, [ids[0], ids[0]]));
});
