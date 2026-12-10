import { zOptionalString, zObjectId, zRequiredNumber, zRequiredString } from '@/lib/validation';
import { z } from 'zod';
import { ASSET_OWNERSHIP_TYPE, ASSET_STATUS } from '@/constant/assetStatus';

export const createAssetSchema = z.object({
    name: zRequiredString('Ten thiet bi'),
    // Để trống -> hệ thống tự sinh mã thông minh theo loại-nhãn-nguồn-STT.
    machineCode: zOptionalString(),
    legacyTagNumber: z.string().trim().max(64).optional(),
    // Mã viết tắt loại máy do người dùng xác nhận khi loại chưa có mã (để ghi nhớ).
    typeCode: zOptionalString(),
    serial: zOptionalString(),
    type: zRequiredString('Loai may'),
    model: zRequiredString('Model may'),
    note: zOptionalString(),
    status: z.nativeEnum(ASSET_STATUS).optional(),
    statusNote: zOptionalString(),
    ownershipType: z.nativeEnum(ASSET_OWNERSHIP_TYPE).optional(),
    brandId: zObjectId('Nhan hieu'),
    plantId: zObjectId('Co so'),
    area: zOptionalString(),
    purchaseDate: zOptionalString(),
    purchasePrice: zRequiredNumber('Gia mua', 0).optional(),
    specifications: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
    imageUrl: zOptionalString(),
    verificationImages: z.array(z.string().trim().url({ message: 'Link anh khong hop le' })).max(3).optional(),
    lastMaintenanceDate: zOptionalString(),
    nextMaintenanceDate: zOptionalString(),
});

export const updateAssetSchema = z.object({
    name: zOptionalString(),
    machineCode: zOptionalString(),
    legacyTagNumber: z.string().trim().max(64).optional(),
    serial: zOptionalString(),
    type: zOptionalString(),
    model: zOptionalString(),
    note: zOptionalString(),
    status: z.nativeEnum(ASSET_STATUS).optional(),
    statusNote: zOptionalString(),
    ownershipType: z.nativeEnum(ASSET_OWNERSHIP_TYPE).optional(),
    brandId: zObjectId('Nhan hieu').optional(),
    plantId: zObjectId('Co so').optional(),
    area: zOptionalString(),
    purchaseDate: zOptionalString(),
    purchasePrice: z.number().min(0).optional(),
    specifications: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
    imageUrl: zOptionalString(),
    verificationImages: z.array(z.string().trim().url({ message: 'Link anh khong hop le' })).max(3).optional(),
    lastMaintenanceDate: zOptionalString(),
    nextMaintenanceDate: zOptionalString(),
});
