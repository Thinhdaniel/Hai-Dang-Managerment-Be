import mongoose from 'mongoose';

const schema = new mongoose.Schema(
    {
        batchId: { type: mongoose.Schema.Types.ObjectId, required: true },
        version: { type: Number, required: true },
        action: { type: String, enum: ['save', 'return'], required: true },
        actorId: { type: String, required: true },
        happenedAt: { type: Date, required: true },
        note: String,
        previousLines: mongoose.Schema.Types.Mixed,
        lines: mongoose.Schema.Types.Mixed,
    },
    { timestamps: true, versionKey: false }
);
schema.index({ batchId: 1, version: -1 }, { unique: true });

export default mongoose.model('BorrowingKitEvent', schema);
