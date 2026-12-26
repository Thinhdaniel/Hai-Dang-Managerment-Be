import { zOptionalString, zRequiredString } from '@/lib/validation';
import { z } from 'zod';

const policyFields = {
    issuePolicy: z.enum(['consumable', 'replacement', 'recoverable']).optional(),
    purchasePack: z.object({
        unit: z.string().trim().min(1).max(60),
        size: z.number().int().positive(),
    }).nullable().optional(),
};

export const createMaterialSchema = z.object({
    ...policyFields,
    name: zRequiredString('Ten vat tu'),
    code: zOptionalString(),
    category: zOptionalString(),
    unit: zRequiredString('Don vi tinh'),
    description: zOptionalString(),
    minStockLevel: z.number().min(0).optional(),
    trackInventory: z.boolean().optional(),
    reuseTrackingMode: z.enum(['none', 'quantity', 'serialized']).optional(),
    defaultReturnDays: z.number().int().min(0).max(3650).optional(),
    conditionCheckRequired: z.boolean().optional(),
    isActive: z.boolean().optional(),
});

export const updateMaterialSchema = z.object({
    ...policyFields,
    name: zOptionalString(),
    code: zOptionalString(),
    category: zOptionalString(),
    unit: zOptionalString(),
    description: zOptionalString(),
    minStockLevel: z.number().min(0).optional(),
    trackInventory: z.boolean().optional(),
    reuseTrackingMode: z.enum(['none', 'quantity', 'serialized']).optional(),
    defaultReturnDays: z.number().int().min(0).max(3650).optional(),
    conditionCheckRequired: z.boolean().optional(),
    isActive: z.boolean().optional(),
});
