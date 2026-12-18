import { openTransferFilter } from '@/utils/transferWorkflow';
import Transfer from '@/models/Transfer';
import { applyPopulate, WORKFLOW_POPULATE } from '@/services/service.helpers';

type TransferFilter = Record<string, unknown>;

type FindManyOptions = {
    limit?: number;
    skip?: number;
    sort?: string;
};

export const transferRepository = {
    countDocuments(filter: TransferFilter) {
        return Transfer.countDocuments(filter);
    },

    create(data: Record<string, unknown>) {
        return Transfer.create(data);
    },

    findById(id: string,scope:TransferFilter={}) {
        return applyPopulate(Transfer.findOne({ ...scope, _id: id, isDeleted: { $ne: true } }), WORKFLOW_POPULATE.transfer);
    },

    findByAssetId(assetId: string,scope:TransferFilter={}) {
        return applyPopulate(
            Transfer.find({
                $and:[scope],
                isDeleted: { $ne: true },
                $or: [{ assetId }, { assetIds: assetId }],
            }),
            WORKFLOW_POPULATE.transfer
        ).sort({
            transferDate: -1,
            createdAt: -1,
        });
    },

    findMany(filter: TransferFilter, { limit, skip, sort = '-createdAt' }: FindManyOptions = {}) {
        let query = applyPopulate(Transfer.find(filter), WORKFLOW_POPULATE.transfer).sort(sort);

        if (typeof skip === 'number') {
            query = query.skip(skip);
        }

        if (typeof limit === 'number') {
            query = query.limit(limit);
        }

        return query;
    },

    findOpenByAssetId(assetId: string) {
        return Transfer.findOne(openTransferFilter([assetId])).sort({ createdAt: -1 });
    },

    findOpenByAssetIds(assetIds: string[]) {
        return Transfer.find(openTransferFilter(assetIds)).sort({ createdAt: -1 });
    },

    updateById(id: string, update: Record<string, unknown>) {
        return applyPopulate(
            Transfer.findOneAndUpdate({ _id: id, isDeleted: { $ne: true } }, update, {
                returnDocument: 'after',
                runValidators: true,
            }),
            WORKFLOW_POPULATE.transfer
        );
    },
};
