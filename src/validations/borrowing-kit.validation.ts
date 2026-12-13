import { zObjectId } from '@/lib/validation';
import { z } from 'zod';

const quantity = z.number().int().min(0).max(100_000);
const lineId = z.string().uuid();
const borrowingId = zObjectId('Hồ sơ máy mượn').transform((id) => id.toLowerCase());

export const saveBorrowingKitSchema = z.object({
    version: z.number().int().nonnegative(),
    receivedAt: z.iso.datetime({ offset: true }).optional(),
    note: z.string().trim().max(500).optional(),
    lines: z
        .array(
            z.object({
                id: lineId,
                name: z.string().trim().min(1).max(160),
                unit: z.string().trim().min(1).max(32),
                expected: quantity,
                sourceRow: z.string().trim().max(40).optional(),
                note: z.string().trim().max(500).optional(),
                allocations: z.array(z.object({ borrowingId: borrowingId.nullable(), quantity })).max(100),
            })
        )
        .max(100),
});

export const returnBorrowingKitSchema = z.object({
    version: z.number().int().positive(),
    returnedAt: z.iso.datetime({ offset: true }),
    note: z.string().trim().max(500).optional(),
    entries: z
        .array(
            z.object({
                lineId,
                borrowingId: borrowingId.nullable(),
                quantity: quantity.min(1),
            })
        )
        .min(1)
        .max(500),
});

export const borrowingKitDocumentKindSchema = z.enum(['receipt', 'condition', 'return']);
export const orderBorrowingKitDocumentsSchema = z.object({
    ids: z.array(zObjectId('Ảnh chứng từ').transform((id) => id.toLowerCase())).max(12),
});
