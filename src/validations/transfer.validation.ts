import { zObjectId, zRequiredString } from '@/lib/validation';
import { z } from 'zod';

export const createTransferSchema = z
    .object({
        assetId: zObjectId('Thiet bi').optional(),
        assetIds: z.array(zObjectId('Thiet bi')).min(1, 'Vui long chon it nhat mot thiet bi').max(200).optional(),
        toPlantId: zObjectId('Co so den'),
        reason: zRequiredString('Lý do điều chuyển').max(1000),
        transferDate: zRequiredString('Ngày điều chuyển').refine(
            (value) => Number.isFinite(Date.parse(value)),
            'Ngày không hợp lệ'
        ),
        toArea: z.string().trim().max(150).optional(),
        note: z.string().trim().max(2000).optional(),
        purpose: z.enum(['production', 'storage', 'relocation', 'repair', 'other']).optional(),
        expectedAt: z.iso.datetime({ offset: true }).optional(),
        workflowVersion: z.literal(2).optional(),
    })
    .refine((value) => Boolean(value.assetId || value.assetIds?.length), {
        message: 'Vui long chon thiet bi',
        path: ['assetIds'],
    });

export const rejectTransferSchema = z.object({
    reason: zRequiredString('Ly do tu choi'),
});

export const cancelTransferSchema = z.object({
    reason: zRequiredString('Ly do huy'),
});

export const completeTransferSchema = z.object({
    receivedBy: zRequiredString('Nguoi nhan ban giao'),
    handoverImages: z.array(z.string().url()).max(3).optional(),
    kitPartsConfirmed: z.boolean().optional(),
});

const transferPart = z.object({
    id: z.string().min(1).max(150),
    actual: z.number().int().min(0).max(1000000),
});
const transferLine = z.object({
    assetId: zObjectId('Máy').toLowerCase(),
    check: z.enum(['qr', 'manual']).optional(),
    area: z.string().trim().min(1).max(150).optional(),
    usage: z.enum(['active', 'storage', 'awaiting_installation', 'inspection', 'preserve', 'broken']).optional(),
    parts: z.array(transferPart).max(500).optional(),
    issue: z
        .object({
            reason: zRequiredString('Nội dung chênh lệch').max(1000),
            owner: zRequiredString('Người phụ trách').max(150),
            dueAt: z.iso.datetime({ offset: true }),
        })
        .optional(),
});

export const movementSchema = z
    .object({
        requestId: z.string().regex(/^[\w-]{8,100}$/),
        revision: z.number().int().nonnegative(),
        action: z.enum(['dispatch', 'receive', 'internal', 'resolve', 'close_unsent', 'return', 'report', 'install']),
        lines: z.array(transferLine).min(1).max(200),
        person: z.string().trim().max(150).optional(),
        carrier: z.string().trim().max(150).optional(),
        note: z.string().trim().max(2000).optional(),
        occurredAt: z.iso.datetime({ offset: true }).optional(),
        images: z
            .array(z.url({ protocol: /^https$/ }).max(2048))
            .max(3)
            .optional(),
    })
    .refine(
        (v) => new Set(v.lines.map((l) => l.assetId)).size === v.lines.length,
        'Máy bị lặp trong cùng lần giao nhận'
    );

export type Movement = z.infer<typeof movementSchema>;
