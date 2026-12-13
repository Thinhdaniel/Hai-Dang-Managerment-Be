import mongoose from 'mongoose';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { USER_ROLE } from '@/constant/allowedRoles';
import { BORROWING_BATCH_STATUS, resolveBorrowingDirection } from '@/constant/borrowing';
import { BadRequestError, DuplicateError, NotFoundError } from '@/errors/customError';
import Borrowing from '@/models/Borrowing';
import BorrowingBatch from '@/models/BorrowingBatch';
import BorrowingKitDocument from '@/models/BorrowingKitDocument';
import BorrowingKitEvent from '@/models/BorrowingKitEvent';
import Transfer from '@/models/Transfer';
import User from '@/models/User';
import { applyKitReturns, kitOutstanding, mergeKitLines, type KitReceipt } from '@/utils/borrowingKit';
import {
    borrowingKitDocumentKindSchema,
    returnBorrowingKitSchema,
    saveBorrowingKitSchema,
} from '@/validations/borrowing-kit.validation';
import { sendSuccess } from './service.helpers';

const param = (req: Request, name: string) => String(req.params[name]);
const openTransfers = (assetIds: mongoose.Types.ObjectId[]) => ({
    isDeleted: { $ne: true },
    status: { $in: ['pending', 'approved'] },
    $or: [{ assetId: { $in: assetIds } }, { assetIds: { $in: assetIds } }],
});

export function assertBorrowingKitAccess(req: Request, plantId: unknown) {
    const userPlant = (req.user as { plantId?: { _id?: unknown } | string } | undefined)?.plantId;
    const userPlantId = typeof userPlant === 'object' ? (userPlant?._id ?? userPlant) : userPlant;
    const facility = (plantId as { _id?: unknown } | undefined)?._id ?? plantId;
    if (req.role === USER_ROLE.MANAGER && String(userPlantId ?? '') !== String(facility))
        throw new NotFoundError('Không tìm thấy hồ sơ nhận theo bộ tại cơ sở của bạn.');
}

async function loadBatch(req: Request, session?: mongoose.ClientSession) {
    const batch = await BorrowingBatch.findOne({ _id: param(req, 'id'), isDeleted: { $ne: true } }).session(
        session ?? null
    );
    if (!batch || resolveBorrowingDirection(batch.direction, batch.type) !== 'inbound') {
        throw new NotFoundError('Không tìm thấy hồ sơ nhận theo bộ tại cơ sở của bạn.');
    }
    assertBorrowingKitAccess(req, batch.plantId);
    return batch;
}

export const serializeKitDocument = (doc: { _id: unknown; name: string; kind: string; createdAt: Date }) => ({
    id: String(doc._id),
    name: doc.name,
    kind: doc.kind,
    createdAt: doc.createdAt,
});

export async function getBorrowingKit(req: Request, res: Response) {
    const batch = await loadBatch(req);
    const [documents, history] = await Promise.all([
        BorrowingKitDocument.find({ batchId: batch._id }).sort({ createdAt: 1, _id: 1 }).lean(),
        BorrowingKitEvent.find({ batchId: batch._id })
            .select('version action actorId happenedAt note createdAt')
            .sort({ version: -1 })
            .limit(30)
            .lean(),
    ]);
    const actorIds = [...new Set(history.map((e) => e.actorId))].filter((id) => mongoose.isValidObjectId(id));
    const actors = actorIds.length
        ? await User.find({ _id: { $in: actorIds } })
              .select('fullname username')
              .lean()
        : [];
    const byActor = new Map(actors.map((actor) => [String(actor._id), actor.fullname || actor.username]));
    const order = new Map(batch.kitDocumentOrder?.map((id, i) => [id, i]));
    const ordered = documents
        .map(serializeKitDocument)
        .sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
    return sendSuccess(
        res,
        {
            receipt: (batch.kitReceipt as KitReceipt | undefined) ?? null,
            documents: ordered,
            history: history.map((e) => ({
                version: e.version,
                action: e.action,
                actorId: e.actorId,
                actorName: byActor.get(e.actorId),
                happenedAt: e.happenedAt,
                note: e.note,
                createdAt: e.createdAt,
            })),
        },
        'Đã tải hồ sơ nhận theo bộ'
    );
}

export async function updateBorrowingKit(req: Request, res: Response, action: 'save' | 'return') {
    const payload = req.body as z.infer<typeof saveBorrowingKitSchema> | z.infer<typeof returnBorrowingKitSchema>;
    let result!: KitReceipt;
    await mongoose.connection.transaction(async (session) => {
        const batch = await loadBatch(req, session);
        const before = batch.kitReceipt as KitReceipt | undefined;
        if (batch.status === 'cancelled' || batch.status === 'returned')
            throw new BadRequestError('Lô đã đóng, không thể chỉnh danh mục nhận/trả.');
        if ((before?.version ?? 0) !== payload.version)
            throw new DuplicateError('Hồ sơ đã thay đổi. Tải lại trước khi lưu.');
        const items = await Borrowing.find({ batchId: batch._id, isDeleted: { $ne: true } })
            .select('_id assetId status')
            .session(session)
            .lean();
        const transfers = await Transfer.find(openTransfers(items.map((item) => item.assetId)))
            .select('assetId assetIds')
            .session(session)
            .lean();
        const moving = new Set(
            transfers.flatMap((transfer) => [String(transfer.assetId), ...transfer.assetIds.map(String)])
        );
        const blocked = new Set(
            items.filter((item) => moving.has(String(item.assetId))).map((item) => String(item._id))
        );
        const members = new Map(items.map((item) => [String(item._id), item.status ?? 'active']));
        const now = new Date();
        let happenedAt = now;
        if ('entries' in payload) {
            happenedAt = new Date(payload.returnedAt);
            if (
                happenedAt.getTime() < (before?.receivedAt ? Date.parse(before.receivedAt) : batch.borrowTime.getTime())
            )
                throw new BadRequestError('Thời điểm trả không được trước thời điểm nhận.');
            result = {
                ...before,
                version: payload.version + 1,
                lines: applyKitReturns(before?.lines ?? [], payload.entries, blocked),
                updatedAt: now.toISOString(),
            };
        } else {
            if (payload.receivedAt) happenedAt = new Date(payload.receivedAt);
            result = {
                version: payload.version + 1,
                lines: mergeKitLines(before?.lines ?? [], payload.lines, members, blocked),
                receivedAt: before?.receivedAt ?? payload.receivedAt,
                updatedAt: now.toISOString(),
            };
        }
        batch.kitReceipt = result;
        if (
            action === 'return' &&
            !kitOutstanding(result) &&
            items.length > 0 &&
            items.every((item) => item.status === 'returned')
        ) {
            batch.status = BORROWING_BATCH_STATUS.RETURNED;
            batch.closedAt = now;
            batch.closedBy = new mongoose.Types.ObjectId(req.userId);
        }
        await batch.save({ session });
        await BorrowingKitEvent.create(
            [
                {
                    batchId: batch._id,
                    version: result.version,
                    action,
                    actorId: req.userId,
                    happenedAt,
                    note: payload.note,
                    previousLines: before?.lines ?? [],
                    lines: result.lines,
                },
            ],
            { session }
        );
    });
    return sendSuccess(res, result, 'Đã lưu đối chiếu linh kiện');
}

function detectedMime(bytes: Buffer) {
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
    if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
    if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    return null;
}

export async function uploadBorrowingKitDocument(req: Request, res: Response) {
    const kind = borrowingKitDocumentKindSchema.safeParse(req.query.kind);
    const file = req.file;
    const mime = file && detectedMime(file.buffer);
    if (!kind.success || !file || !mime || mime !== file.mimetype)
        throw new BadRequestError('Chọn ảnh JPG, PNG hoặc WebP hợp lệ và loại chứng từ.');
    const doc = await mongoose.connection.transaction(async (session) => {
        const batch = await loadBatch(req, session);
        if (batch.status === 'cancelled') throw new BadRequestError('Lô đã hủy.');
        const count = await BorrowingKitDocument.countDocuments({ batchId: batch._id }).session(session);
        if (count >= 12) throw new BadRequestError('Tối đa 12 ảnh chứng từ cho mỗi lô.');
        // Serialize concurrent uploads through the batch document before inserting the image.
        await BorrowingBatch.updateOne({ _id: batch._id }, { $inc: { kitDocumentRevision: 1 } }, { session });
        const [created] = await BorrowingKitDocument.create(
            [
                {
                    batchId: batch._id,
                    kind: kind.data,
                    name: file.originalname.slice(0, 160),
                    mime,
                    bytes: file.buffer,
                    uploadedBy: req.userId,
                },
            ],
            { session }
        );
        return created;
    });
    return sendSuccess(res, serializeKitDocument(doc), 'Đã lưu ảnh chứng từ', 201);
}

export async function readBorrowingKitDocument(req: Request, res: Response) {
    const batch = await loadBatch(req);
    const doc = await BorrowingKitDocument.findOne({ _id: param(req, 'documentId'), batchId: batch._id }).select(
        '+bytes'
    );
    if (!doc) throw new NotFoundError('Không tìm thấy ảnh chứng từ.');
    return res
        .set({
            'Content-Type': doc.mime,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': 'inline',
        })
        .send(doc.bytes);
}

export async function orderBorrowingKitDocuments(req: Request, res: Response) {
    const ids: string[] = req.body.ids;
    await mongoose.connection.transaction(async (session) => {
        const batch = await loadBatch(req, session);
        if (batch.status === 'cancelled') throw new BadRequestError('Lô đã hủy.');
        const documents = await BorrowingKitDocument.find({ batchId: batch._id }).select('_id').session(session).lean();
        if (
            new Set(ids).size !== ids.length ||
            ids.length !== documents.length ||
            documents.some((doc) => !ids.includes(String(doc._id)))
        )
            throw new DuplicateError('Danh sách ảnh đã thay đổi. Tải lại trước khi sắp xếp.');
        batch.kitDocumentOrder = ids;
        await batch.save({ session });
    });
    return sendSuccess(res, ids, 'Đã lưu thứ tự ảnh chứng từ');
}
