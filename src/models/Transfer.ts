import mongoose from 'mongoose';

const transferEvent = new mongoose.Schema(
    {
        requestId: String,
        digest: String,
        action: { type: String, required: true },
        actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        actorName: String,
        occurredAt: Date,
        recordedAt: Date,
        person: String,
        carrier: String,
        note: String,
        assetIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Asset' }],
        images: { type: [String], default: undefined },
        // Immutable validated per-line results, including original counts before resolving a discrepancy.
        results: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    },
    { _id: false }
);

const TransferSchema = new mongoose.Schema(
    {
        workflowVersion: Number,
        revision: Number,
        purpose: String,
        expectedAt: Date,
        reminderAt: Date,
        sourceName: String,
        destinationName: String,
        unallocated: {
            type: [{ _id: false, batchCode: String, name: String, quantity: Number, unit: String }],
            default: undefined,
        },
        code: String,
        openAssetIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
        events: { type: [transferEvent], default: undefined },
        assetId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Asset',
            required: true,
        },
        assetIds: {
            type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Asset' }],
            default: [],
        },
        fromPlantId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Plant',
            required: true,
        },
        fromArea: {
            type: String,
            trim: true,
        },
        sourceSnapshots: {
            type: [
                {
                    assetId: {
                        type: mongoose.Schema.Types.ObjectId,
                        ref: 'Asset',
                        required: true,
                    },
                    plantId: {
                        type: mongoose.Schema.Types.ObjectId,
                        ref: 'Plant',
                    },
                    area: {
                        type: String,
                        trim: true,
                    },
                    machineCode: {
                        type: String,
                        trim: true,
                    },
                    name: {
                        type: String,
                        trim: true,
                    },
                    serial: String,
                    legacyTagNumber: String,
                    machineType: String,
                    model: String,
                    brandName: String,
                    ownershipType: String,
                    status: String,
                    floorPos: { x: Number, y: Number },
                    batchCode: String,
                    borrowingId: String,
                    sentAt: Date,
                    receivedAt: Date,
                    receiveArea: String,
                    receiveStatus: String,
                    finalStatus: String,
                    installedAt: Date,
                    receivedBy: String,
                    closedAt: Date,
                    previousInstallId: String,
                    issue: {
                        type: new mongoose.Schema(
                            {
                                reason: String,
                                owner: String,
                                dueAt: Date,
                                resolvedAt: Date,
                                resolution: String,
                                resolvedBy: String,
                                resolutionNote: String,
                            },
                            { _id: false }
                        ),
                        default: undefined,
                    },
                    kitParts: {
                        type: [
                            {
                                _id: false,
                                id: String,
                                name: String,
                                unit: String,
                                quantity: Number,
                                actual: Number,
                                final: Number,
                            },
                        ],
                        default: undefined,
                    },
                },
            ],
            default: [],
        },
        toPlantId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Plant',
            required: true,
        },
        toArea: {
            type: String,
            trim: true,
        },
        status: {
            type: String,
            enum: ['pending', 'approved', 'completed', 'rejected', 'cancelled'],
            default: 'pending',
        },
        reason: {
            type: String,
            required: true,
            trim: true,
        },
        transferDate: {
            type: Date,
            required: true,
        },
        approvedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
        },
        approvedAt: {
            type: Date,
        },
        completedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
        },
        completedAt: {
            type: Date,
        },
        receivedBy: {
            type: String,
            trim: true,
        },
        handoverImages: {
            type: [String],
            default: [],
        },
        kitPartsConfirmed: Boolean,
        cancelledBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
        },
        cancelledAt: {
            type: Date,
        },
        cancelReason: {
            type: String,
            trim: true,
        },
        note: {
            type: String,
            trim: true,
        },
        rejectReason: {
            type: String,
            trim: true,
        },
        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
        },
        isDeleted: {
            type: Boolean,
            default: false,
        },
        deletedAt: {
            type: Date,
        },
    },
    {
        timestamps: true,
        versionKey: false,
    }
);

TransferSchema.index({ assetId: 1 });
TransferSchema.index({ assetIds: 1 });
TransferSchema.index({ fromPlantId: 1 });
TransferSchema.index({ toPlantId: 1 });
TransferSchema.index({ status: 1 });
TransferSchema.index({ assetId: 1, status: 1 });
TransferSchema.index({ assetIds: 1, status: 1 });
TransferSchema.index({ openAssetIds: 1 }, { sparse: true });
TransferSchema.index({ code: 1 }, { sparse: true, unique: true });

const Transfer = mongoose.model('Transfer', TransferSchema);

export default Transfer;
