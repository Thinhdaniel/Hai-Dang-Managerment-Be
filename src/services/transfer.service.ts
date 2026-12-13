import { ASSET_STATUS } from '@/constant/assetStatus';
import { BORROWING_DIRECTION, BORROWING_ITEM_STATUS, resolveBorrowingDirection } from '@/constant/borrowing';
import { BadRequestError, DuplicateError, NotFoundError } from '@/errors/customError';
import Asset from '@/models/Asset';
import Borrowing from '@/models/Borrowing';
import BorrowingBatch from '@/models/BorrowingBatch';
import Transfer from '@/models/Transfer';
import TransferHistory from '@/models/TransferHistory';
import User from '@/models/User';
import { transferRepository } from '@/repositories/transfer.repository';
import { getPagination } from '@/utils/pagination';
import { serializeTransfer } from '@/utils/serializers';
import { isAssetStatusBlockedForTransfer } from '@/utils/transferEligibility';
import { kitPartsForBorrowing, type KitReceipt } from '@/utils/borrowingKit';
import { sendSerializedItem, sendSerializedList, sendSerializedPage } from './service.helpers';
import { notifyAdmins, notifyUser, getActorName } from './notification.helper';
import { appendWorkflowSystemMessage } from './chat.service';
import { NextFunction, Request, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import mongoose from 'mongoose';

const buildFilter = async (query: Request['query']) => {
    const filter: Record<string, any> = { isDeleted: { $ne: true } };
    const andConditions: Record<string, any>[] = [];

    if (query.assetId) andConditions.push({ $or: [{ assetId: query.assetId }, { assetIds: query.assetId }] });
    if (query.fromPlantId) filter.fromPlantId = query.fromPlantId;
    if (query.toPlantId) filter.toPlantId = query.toPlantId;
    if (query.status) filter.status = query.status;

    if (query.search) {
        const regex = new RegExp(String(query.search), 'i');
        const assetIds = await Asset.find({
            isDeleted: { $ne: true },
            $or: [{ name: regex }, { machineCode: regex }, { serial: regex }],
        }).distinct('_id');

        andConditions.push({
            $or: [
                { reason: regex },
                { note: regex },
                { fromArea: regex },
                { toArea: regex },
                { assetId: { $in: assetIds } },
                { assetIds: { $in: assetIds } },
            ],
        });
    }

    if (andConditions.length) {
        filter.$and = andConditions;
    }

    return filter;
};

const getParamValue = (value: string | string[]) => (Array.isArray(value) ? value[0] : value);
const trimLocation = (value?: string | null) => value?.trim() || undefined;
const toDocumentId = (value: unknown) =>
    value && typeof value === 'object' && '_id' in (value as Record<string, unknown>)
        ? String((value as Record<string, unknown>)._id)
        : String(value);
const sameId = (left: unknown, right: unknown) => String(left) === String(right);

const getTransferAssets = (transfer: any) => {
    const populatedAssets = Array.isArray(transfer?.assetIds)
        ? transfer.assetIds.filter((asset: any) => asset && typeof asset === 'object' && asset._id)
        : [];

    if (populatedAssets.length) return populatedAssets;
    return transfer?.assetId && typeof transfer.assetId === 'object' ? [transfer.assetId] : [];
};

const getTransferAssetIds = (transfer: any): string[] => {
    const populatedAssetIds = getTransferAssets(transfer).map((asset: any) => toDocumentId(asset));
    if (populatedAssetIds.length) return populatedAssetIds;

    return [toDocumentId(transfer.assetId)].filter((assetId): assetId is string =>
        Boolean(assetId && assetId !== 'undefined')
    );
};

const formatAssetLabel = (assets: any[]) => {
    if (assets.length === 1) return assets[0]?.name || 'Thiet bi';
    return `${assets.length} thiet bi`;
};

const buildSourceAreaSummary = (assets: any[]) => {
    const areas = Array.from(new Set(assets.map((asset) => trimLocation(asset.area)).filter(Boolean)));
    if (!areas.length) return undefined;
    if (areas.length === 1) return areas[0];
    return 'Nhiều khu vực';
};

const loadTransferableAssets = async (assetIds: string[]) => {
    const [assets, blockingBorrowings] = await Promise.all([
        Asset.find({ _id: { $in: assetIds }, isDeleted: { $ne: true } }),
        Borrowing.find({
            assetId: { $in: assetIds },
            direction: BORROWING_DIRECTION.OUTBOUND,
            status: { $in: [BORROWING_ITEM_STATUS.DRAFT, BORROWING_ITEM_STATUS.ACTIVE] },
            isDeleted: { $ne: true },
        }).select('assetId'),
    ]);

    if (assets.length !== assetIds.length) {
        throw new NotFoundError('Mot so thiet bi khong ton tai');
    }

    const blockedLifecycleAssets = assets.filter((asset) => isAssetStatusBlockedForTransfer(asset.status));
    if (blockedLifecycleAssets.length) {
        throw new BadRequestError(
            `Khong the dieu chuyen may dang cho doi tac muon, da dong hoac dang vao quy trinh thanh ly: ${blockedLifecycleAssets.map((asset) => asset.machineCode || asset.name).join(', ')}`
        );
    }

    if (blockingBorrowings.length) {
        const blockedIds = new Set(blockingBorrowings.map((item) => String(item.assetId)));
        const blockedLabels = assets
            .filter((asset) => blockedIds.has(String(asset._id)))
            .map((asset) => asset.machineCode || asset.name)
            .join(', ');
        throw new BadRequestError(
            `Khong the dieu chuyen may dang nam trong lo cho doi tac muon chua ket thuc: ${blockedLabels}`
        );
    }

    return assets;
};

export const getAllTransfers = async (req: Request, res: Response, next: NextFunction) => {
    const filter = await buildFilter(req.query);
    const { page, limit, skip } = getPagination(req.query as Record<string, any>);

    const [items, total] = await Promise.all([
        transferRepository.findMany(filter, { sort: '-createdAt', skip, limit }),
        transferRepository.countDocuments(filter),
    ]);

    return sendSerializedPage(
        res,
        items,
        total,
        page,
        limit,
        serializeTransfer,
        'Lay danh sach dieu chuyen thanh cong'
    );
};

export const getTransferByAsset = async (req: Request, res: Response, next: NextFunction) => {
    const assetId = getParamValue(req.params.assetId);
    const items = await transferRepository.findByAssetId(assetId);

    return sendSerializedList(res, items, serializeTransfer, 'Lay lich su dieu chuyen thanh cong');
};

export const getTransferById = async (req: Request, res: Response, next: NextFunction) => {
    const transferId = getParamValue(req.params.id);
    const item = await transferRepository.findById(transferId);

    if (!item) throw new NotFoundError('Khong tim thay lenh dieu chuyen');

    return sendSerializedItem(res, item, serializeTransfer, 'Lay chi tiet dieu chuyen thanh cong');
};

const getUserDisplayName = (user: any) => user?.fullname || user?.username || user?.email || '';

const buildTransferUserNames = async (transfer: any) => {
    const ids = [
        toDocumentId(transfer.createdBy),
        toDocumentId(transfer.approvedBy),
        toDocumentId(transfer.completedBy),
        toDocumentId(transfer.cancelledBy),
    ].filter((id) => id && id !== 'undefined');

    if (!ids.length) return {};

    const users = await User.find({ _id: { $in: ids }, isDeleted: { $ne: true } })
        .select('fullname username email')
        .lean();
    const byId = new Map(users.map((user: any) => [String(user._id), getUserDisplayName(user)]));

    return {
        createdByName: byId.get(toDocumentId(transfer.createdBy)) || '',
        approvedByName: byId.get(toDocumentId(transfer.approvedBy)) || '',
        completedByName: byId.get(toDocumentId(transfer.completedBy)) || '',
        cancelledByName: byId.get(toDocumentId(transfer.cancelledBy)) || '',
    };
};

export const exportTransferStockOutXlsx = async (req: Request, res: Response, next: NextFunction) => {
    const transferId = getParamValue(req.params.id);
    const item = await transferRepository.findById(transferId);

    if (!item) throw new NotFoundError('Khong tim thay lenh dieu chuyen');
    if (!['approved', 'completed'].includes(String((item as any).status))) {
        throw new BadRequestError('Chi co the xuat phieu xuat kho cho lenh da duoc duyet hoac da hoan tat');
    }

    const plain = {
        ...serializeTransfer(item),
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

export const createTransfer = async (req: Request, res: Response, next: NextFunction) => {
    const requestedAssetIds = Array.from(
        new Set([...(req.body.assetIds ?? []), req.body.assetId].filter(Boolean).map(String))
    );

    if (!requestedAssetIds.length) {
        throw new BadRequestError('Vui long chon thiet bi');
    }

    const assets = await loadTransferableAssets(requestedAssetIds);

    const existingOpenTransfers = await transferRepository.findOpenByAssetIds(requestedAssetIds);

    if (existingOpenTransfers.length) {
        const blockedAssetIds = new Set(
            existingOpenTransfers.flatMap((transfer: any) => getTransferAssetIds(transfer))
        );
        const blockedNames = assets
            .filter((asset) => blockedAssetIds.has(String(asset._id)))
            .map((asset) => asset.name)
            .join(', ');

        throw new DuplicateError(
            blockedNames
                ? `Thiet bi dang co lenh dieu chuyen chua hoan tat: ${blockedNames}`
                : 'Thiet bi dang co lenh dieu chuyen chua hoan tat'
        );
    }

    const [firstAsset] = assets;
    const hasDifferentSource = assets.some((asset) => !sameId(asset.plantId, firstAsset.plantId));

    if (hasDifferentSource) {
        throw new BadRequestError('Chi co the tao mot lenh cho cac thiet bi cung co so hien tai');
    }

    const fromArea = buildSourceAreaSummary(assets);
    const toArea = trimLocation(req.body.toArea);
    const unchangedDestinationAssets = assets.filter(
        (asset) => sameId(asset.plantId, req.body.toPlantId) && trimLocation(asset.area) === toArea
    );

    if (unchangedDestinationAssets.length) {
        throw new BadRequestError(
            `Vi tri dieu chuyen moi phai khac vi tri hien tai cua thiet bi: ${unchangedDestinationAssets.map((asset) => asset.name).join(', ')}`
        );
    }

    const links = await Borrowing.find({
        assetId: { $in: requestedAssetIds },
        batchId: { $exists: true, $ne: null },
        status: 'active',
        isDeleted: { $ne: true },
    })
        .select('assetId batchId direction type')
        .lean();
    const inbound = links.filter((link) => resolveBorrowingDirection(link.direction, link.type) === 'inbound');
    const buildTransfer = (parts = new Map<string, Array<{ name: string; unit: string; quantity: number }>>()) => ({
        ...req.body,
        assetId: firstAsset._id,
        assetIds: assets.map((asset) => asset._id),
        fromPlantId: firstAsset.plantId,
        fromArea,
        sourceSnapshots: assets.map((asset) => ({
            assetId: asset._id,
            plantId: asset.plantId,
            area: trimLocation(asset.area),
            machineCode: asset.machineCode,
            name: asset.name,
            kitParts: parts.get(String(asset._id)),
        })),
        toArea,
        createdBy: req.userId,
    });

    const item = inbound.length
        ? await mongoose.connection.transaction(async (session) => {
              const filter = { _id: { $in: inbound.map((link) => link.batchId) }, isDeleted: { $ne: true } };
              // Share a write with receipt/return updates before taking the transfer snapshot.
              await BorrowingBatch.updateMany(filter, { $inc: { kitWorkflowRevision: 1 } }, { session });
              const remaining = await Borrowing.countDocuments({
                  _id: { $in: inbound.map((link) => link._id) },
                  status: 'active',
                  isDeleted: { $ne: true },
              }).session(session);
              if (remaining !== inbound.length)
                  throw new BadRequestError('Máy trong lô không còn ở trạng thái đang mượn.');
              if (
                  await Transfer.exists({
                      isDeleted: { $ne: true },
                      status: { $in: ['pending', 'approved'] },
                      $or: [{ assetId: { $in: requestedAssetIds } }, { assetIds: { $in: requestedAssetIds } }],
                  }).session(session)
              )
                  throw new DuplicateError('Thiết bị đang có lệnh điều chuyển chưa hoàn tất.');
              const kits = await BorrowingBatch.find(filter).select('kitReceipt').session(session).lean();
              const byBatch = new Map(
                  kits.map((batch) => [String(batch._id), batch.kitReceipt as KitReceipt | undefined])
              );
              const parts = new Map(
                  inbound.flatMap((link) => {
                      const kit = byBatch.get(String(link.batchId));
                      if (!kit) return [];
                      return [
                          [
                              String(link.assetId),
                              kitPartsForBorrowing(kit, String(link._id))
                                  .filter((part) => part.onHand > 0)
                                  .map((part) => ({ name: part.name, unit: part.unit, quantity: part.onHand })),
                          ] as const,
                      ];
                  })
              );
              const [created] = await Transfer.create([buildTransfer(parts)], { session });
              return created;
          })
        : await transferRepository.create(buildTransfer());

    const createdItem = await transferRepository.findById(String(item._id));

    if (!createdItem) throw new NotFoundError('Khong tim thay lenh dieu chuyen');

    // Send notification to admins about new transfer request
    const assetName = formatAssetLabel(getTransferAssets(createdItem));
    const actorName = await getActorName(req.userId);
    await notifyAdmins(
        'notify:new',
        {
            type: 'warning',
            actionType: 'transfer',
            actionId: String(createdItem._id),
            title: 'Yêu cầu điều chuyển mới',
            message: `${actorName} đã tạo yêu cầu điều chuyển ${assetName} từ ${createdItem.fromArea} đến ${createdItem.toArea}`,
        },
        { excludeUserIds: [req.userId] }
    );

    void appendWorkflowSystemMessage(
        'transfer',
        String(createdItem._id),
        `${actorName} đã tạo lệnh điều chuyển ${assetName} từ ${createdItem.fromArea} đến ${createdItem.toArea}.`,
        req.userId
    );

    return sendSerializedItem(
        res,
        createdItem,
        serializeTransfer,
        'Tao lenh dieu chuyen thanh cong',
        StatusCodes.CREATED
    );
};

export const approveTransfer = async (req: Request, res: Response, next: NextFunction) => {
    const transferId = getParamValue(req.params.id);
    const currentTransfer = await transferRepository.findById(transferId);

    if (!currentTransfer) throw new NotFoundError('Khong tim thay lenh dieu chuyen');
    if (currentTransfer.status !== 'pending') {
        throw new BadRequestError('Chi co the duyet lenh dieu chuyen dang cho xu ly');
    }

    await loadTransferableAssets(getTransferAssetIds(currentTransfer));

    const item = await transferRepository.updateById(transferId, {
        status: 'approved',
        approvedBy: req.userId,
        approvedAt: new Date(),
        rejectReason: null,
    });

    if (!item) throw new NotFoundError('Khong tim thay lenh dieu chuyen');

    // Send notification about approved transfer
    const assetName = formatAssetLabel(getTransferAssets(item));
    const actorName = await getActorName(req.userId);
    await notifyAdmins(
        'notify:new',
        {
            type: 'success',
            actionType: 'transfer',
            actionId: String(item._id),
            title: 'Điều chuyển đã được duyệt',
            message: `${actorName} đã duyệt điều chuyển ${assetName}`,
        },
        { excludeUserIds: [req.userId, String((item as any).createdBy)] }
    );

    // Notify người tạo lệnh
    const createdById = String((item as any).createdBy);
    if (createdById && createdById !== req.userId) {
        await notifyUser(createdById, 'notify:new', {
            type: 'success',
            actionType: 'transfer',
            actionId: String(item._id),
            title: 'Lệnh điều chuyển đã được duyệt',
            message: `${actorName} đã duyệt lệnh điều chuyển ${assetName}`,
            isRead: false,
            createdAt: new Date().toISOString(),
        });
    }

    void appendWorkflowSystemMessage(
        'transfer',
        String(item._id),
        `${actorName} đã duyệt lệnh điều chuyển ${assetName}.`,
        req.userId
    );

    return sendSerializedItem(res, item, serializeTransfer, 'Duyet dieu chuyen thanh cong');
};

export const rejectTransfer = async (req: Request, res: Response, next: NextFunction) => {
    const transferId = getParamValue(req.params.id);
    const currentTransfer = await transferRepository.findById(transferId);

    if (!currentTransfer) throw new NotFoundError('Khong tim thay lenh dieu chuyen');
    if (currentTransfer.status !== 'pending') {
        throw new BadRequestError('Chi co the tu choi lenh dieu chuyen dang cho xu ly');
    }

    const item = await transferRepository.updateById(transferId, {
        status: 'rejected',
        rejectReason: req.body.reason,
        approvedBy: req.userId,
        approvedAt: new Date(),
    });

    if (!item) throw new NotFoundError('Khong tim thay lenh dieu chuyen');

    const assetName = formatAssetLabel(getTransferAssets(item));
    const actorName = await getActorName(req.userId);

    await notifyAdmins(
        'notify:new',
        {
            type: 'error',
            actionType: 'transfer',
            actionId: String(item._id),
            title: 'Điều chuyển bị từ chối',
            message: `${actorName} đã từ chối điều chuyển ${assetName}: ${item.rejectReason || 'Không có lý do'}`,
        },
        { excludeUserIds: [req.userId, String((item as any).createdBy)] }
    );

    // Notify người tạo lệnh
    const createdById = String((item as any).createdBy);
    if (createdById && createdById !== req.userId) {
        await notifyUser(createdById, 'notify:new', {
            type: 'error',
            actionType: 'transfer',
            actionId: String(item._id),
            title: 'Lệnh điều chuyển bị từ chối',
            message: `${actorName} đã từ chối lệnh điều chuyển ${assetName}: ${item.rejectReason || 'Không có lý do'}`,
            isRead: false,
            createdAt: new Date().toISOString(),
        });
    }

    void appendWorkflowSystemMessage(
        'transfer',
        String(item._id),
        `${actorName} đã từ chối lệnh điều chuyển ${assetName}. Lý do: ${item.rejectReason || 'Không có lý do'}`,
        req.userId
    );

    return sendSerializedItem(res, item, serializeTransfer, 'Tu choi dieu chuyen thanh cong');
};

export const completeTransfer = async (req: Request, res: Response, next: NextFunction) => {
    const transferId = getParamValue(req.params.id);
    const currentTransfer = await transferRepository.findById(transferId);

    if (!currentTransfer) throw new NotFoundError('Khong tim thay lenh dieu chuyen');
    if (currentTransfer.status !== 'approved') {
        throw new BadRequestError('Chi co the hoan thanh lenh dieu chuyen da duoc duyet');
    }
    if (
        currentTransfer.sourceSnapshots?.some((item: { kitParts?: unknown[] }) => item.kitParts?.length) &&
        req.body.kitPartsConfirmed !== true
    )
        throw new BadRequestError('Cần xác nhận đủ linh kiện theo từng bộ trước khi hoàn tất điều chuyển.');

    const itemAssetIds = getTransferAssetIds(currentTransfer);
    const currentAssets = await loadTransferableAssets(itemAssetIds);

    const item = await transferRepository.updateById(transferId, {
        status: 'completed',
        completedBy: req.userId,
        completedAt: new Date(),
        receivedBy: req.body.receivedBy?.trim() || undefined,
        handoverImages: req.body.handoverImages || [],
        kitPartsConfirmed: req.body.kitPartsConfirmed === true ? true : undefined,
    });

    if (!item) throw new NotFoundError('Khong tim thay lenh dieu chuyen');

    const statusByAssetId = new Map(
        currentAssets.map((asset: any) => [toDocumentId(asset), String(asset.status || ASSET_STATUS.ACTIVE)])
    );

    await Promise.all(
        itemAssetIds.map((assetId) =>
            Asset.findByIdAndUpdate(assetId, {
                plantId: toDocumentId(item.toPlantId),
                area: item.toArea ?? null,
                status: statusByAssetId.get(assetId) || ASSET_STATUS.ACTIVE,
                updatedBy: req.userId,
            })
        )
    );

    // Ghi TransferHistory
    const fromPlantName = (item.fromPlantId as any)?.name || String(item.fromPlantId);
    const toPlantName = (item.toPlantId as any)?.name || String(item.toPlantId);
    await TransferHistory.insertMany(
        itemAssetIds.map((assetId) => ({
            machineId: assetId,
            fromPlantId: toDocumentId(item.fromPlantId),
            fromPlant: fromPlantName,
            toPlantId: toDocumentId(item.toPlantId),
            toPlant: toPlantName,
            note: item.note || undefined,
            createdBy: req.userId,
        }))
    );

    const assetName = formatAssetLabel(getTransferAssets(item));
    const actorName = await getActorName(req.userId);

    await notifyAdmins(
        'notify:new',
        {
            type: 'success',
            actionType: 'transfer',
            actionId: String(item._id),
            title: 'Điều chuyển hoàn tất',
            message: `${actorName} đã hoàn tất điều chuyển ${assetName} đến ${item.toArea || toPlantName}`,
        },
        { excludeUserIds: [req.userId, String((item as any).createdBy)] }
    );

    // Notify người tạo lệnh
    const createdById = String((item as any).createdBy);
    if (createdById && createdById !== req.userId) {
        await notifyUser(createdById, 'notify:new', {
            type: 'success',
            actionType: 'transfer',
            actionId: String(item._id),
            title: 'Lệnh điều chuyển hoàn tất',
            message: `${assetName} đã được điều chuyển thành công đến ${item.toArea || toPlantName}`,
            isRead: false,
            createdAt: new Date().toISOString(),
        });
    }

    void appendWorkflowSystemMessage(
        'transfer',
        String(item._id),
        `${actorName} đã hoàn tất điều chuyển ${assetName} đến ${item.toArea || toPlantName}.`,
        req.userId
    );

    return sendSerializedItem(res, item, serializeTransfer, 'Hoan thanh dieu chuyen thanh cong');
};

export const cancelTransfer = async (req: Request, res: Response, next: NextFunction) => {
    const transferId = getParamValue(req.params.id);
    const currentTransfer = await transferRepository.findById(transferId);

    if (!currentTransfer) throw new NotFoundError('Khong tim thay lenh dieu chuyen');
    if (currentTransfer.status !== 'pending') {
        throw new BadRequestError('Chi co the huy lenh dieu chuyen dang cho xu ly');
    }

    // Chỉ Giám đốc trở lên (Super Admin + Giám đốc) mới được hủy lệnh điều chuyển
    const isDirectorUp = ['admin', 'director'].includes(String(req.role ?? ''));
    if (!isDirectorUp) {
        throw new BadRequestError('Chi Giam doc tro len moi duoc huy lenh dieu chuyen');
    }

    const item = await transferRepository.updateById(transferId, {
        status: 'cancelled',
        cancelledBy: req.userId,
        cancelledAt: new Date(),
        cancelReason: req.body.reason,
    });

    if (!item) throw new NotFoundError('Khong tim thay lenh dieu chuyen');

    const assetName = formatAssetLabel(getTransferAssets(item));
    const actorName = await getActorName(req.userId);

    await notifyAdmins(
        'notify:new',
        {
            type: 'warning',
            actionType: 'transfer',
            actionId: String(item._id),
            title: 'Lệnh điều chuyển bị hủy',
            message: `${actorName} đã hủy lệnh điều chuyển ${assetName}: ${req.body.reason}`,
        },
        { excludeUserIds: [req.userId, String((item as any).createdBy)] }
    );

    void appendWorkflowSystemMessage(
        'transfer',
        String(item._id),
        `${actorName} đã hủy lệnh điều chuyển ${assetName}. Lý do: ${req.body.reason}`,
        req.userId
    );

    return sendSerializedItem(res, item, serializeTransfer, 'Huy dieu chuyen thanh cong');
};
