import mongoose from 'mongoose';

const schema = new mongoose.Schema(
    {
        batchId: { type: mongoose.Schema.Types.ObjectId, required: true },
        kind: { type: String, enum: ['receipt', 'condition', 'return'], required: true },
        name: { type: String, required: true },
        mime: { type: String, required: true },
        bytes: { type: Buffer, required: true, select: false },
        uploadedBy: { type: String, required: true },
    },
    { timestamps: true, versionKey: false }
);
schema.index({ batchId: 1, createdAt: 1, _id: 1 });

export default mongoose.model('BorrowingKitDocument', schema);
