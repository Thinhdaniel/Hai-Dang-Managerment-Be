import { Router } from 'express';
import multer from 'multer';
import { authenticate } from '@/middlewares/authenticationMiddleware';
import { authorize } from '@/middlewares/authorizationMiddleware';
import { validateObjectId } from '@/middlewares/objectIdValidation';
import validator from '@/middlewares/validator';
import { borrowingController } from '@/controllers';
import {
    addOutboundBorrowingAssetsSchema,
    bulkReturnBorrowingBatchSchema,
    cancelOutboundBorrowingBatchSchema,
    confirmOutboundHandoverSchema,
    createBorrowingBatchQrSchema,
    createBorrowingBatchSchema,
    createBorrowingSchema,
    receiveBorrowingBatchByQrSchema,
    receiveBorrowingBatchBulkSchema,
    rejectOutboundBorrowingBatchSchema,
    returnBorrowingSchema,
    updateBorrowingBatchSchema,
} from '@/validations/borrowing.validation';
import { ROLE_GROUPS } from '@/constant/permissions';
import asyncHandler from '@/utils/asyncHandler';
import { BadRequestError } from '@/errors/customError';
import {
    getBorrowingKit,
    orderBorrowingKitDocuments,
    readBorrowingKitDocument,
    updateBorrowingKit,
    uploadBorrowingKitDocument,
} from '@/services/borrowing-kit.service';
import {
    orderBorrowingKitDocumentsSchema,
    returnBorrowingKitSchema,
    saveBorrowingKitSchema,
} from '@/validations/borrowing-kit.validation';

const router = Router();

router.use(authenticate);

router.get('/batches', authorize(...ROLE_GROUPS.MANAGEMENT), borrowingController.getAllBorrowingBatches);
// Dat truoc '/batches/:id' de 'stats' khong bi validateObjectId chan
router.get('/batches/stats', authorize(...ROLE_GROUPS.MANAGEMENT), borrowingController.getBorrowingBatchStats);
const kitAccess = [authorize(...ROLE_GROUPS.MANAGEMENT), validateObjectId];
const kitUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 },
});
router.get('/batches/:id/kit', ...kitAccess, asyncHandler(getBorrowingKit));
router.put(
    '/batches/:id/kit',
    ...kitAccess,
    validator(saveBorrowingKitSchema),
    asyncHandler((req, res) => updateBorrowingKit(req, res, 'save'))
);
router.post(
    '/batches/:id/kit/returns',
    ...kitAccess,
    validator(returnBorrowingKitSchema),
    asyncHandler((req, res) => updateBorrowingKit(req, res, 'return'))
);
router.post(
    '/batches/:id/kit/documents',
    ...kitAccess,
    (req, res, next) =>
        kitUpload.single('image')(req, res, (error) =>
            next(
                error instanceof multer.MulterError ? new BadRequestError('Chọn một ảnh chứng từ, tối đa 5 MB.') : error
            )
        ),
    asyncHandler(uploadBorrowingKitDocument)
);
router.get('/batches/:id/kit/documents/:documentId', ...kitAccess, asyncHandler(readBorrowingKitDocument));
router.put(
    '/batches/:id/kit/documents',
    ...kitAccess,
    validator(orderBorrowingKitDocumentsSchema),
    asyncHandler(orderBorrowingKitDocuments)
);
router.get(
    '/batches/:id/export-xlsx',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    borrowingController.exportBorrowingBatchHandover
);
router.post(
    '/batches',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validator(createBorrowingBatchSchema),
    borrowingController.createBorrowingBatch
);
router.get(
    '/batches/:id',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    borrowingController.getBorrowingBatchById
);
router.patch(
    '/batches/:id',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    validator(updateBorrowingBatchSchema),
    borrowingController.updateBorrowingBatch
);
router.post(
    '/batches/:id/qr-batch',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    validator(createBorrowingBatchQrSchema),
    borrowingController.createBorrowingBatchQr
);
router.post(
    '/batches/:id/receive-by-qr',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    validator(receiveBorrowingBatchByQrSchema),
    borrowingController.receiveBorrowingBatchByQr
);
router.post(
    '/batches/:id/receive-bulk',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    validator(receiveBorrowingBatchBulkSchema),
    borrowingController.receiveBorrowingBatchBulk
);
router.post(
    '/batches/:id/bulk-return',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    validator(bulkReturnBorrowingBatchSchema),
    borrowingController.bulkReturnBorrowingBatch
);
router.post(
    '/batches/:id/outbound-assets',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    validator(addOutboundBorrowingAssetsSchema),
    borrowingController.addOutboundBorrowingAssets
);
router.delete(
    '/batches/:id/outbound-assets/:itemId',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    borrowingController.removeOutboundBorrowingAsset
);
router.post(
    '/batches/:id/submit',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    borrowingController.submitOutboundBorrowingBatch
);
router.post(
    '/batches/:id/approve',
    authorize(...ROLE_GROUPS.DIRECTOR_UP),
    validateObjectId,
    borrowingController.approveOutboundBorrowingBatch
);
router.post(
    '/batches/:id/reject',
    authorize(...ROLE_GROUPS.DIRECTOR_UP),
    validateObjectId,
    validator(rejectOutboundBorrowingBatchSchema),
    borrowingController.rejectOutboundBorrowingBatch
);
router.post(
    '/batches/:id/confirm-handover',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    validator(confirmOutboundHandoverSchema),
    borrowingController.confirmOutboundHandover
);
router.post(
    '/batches/:id/cancel',
    authorize(...ROLE_GROUPS.DIRECTOR_UP),
    validateObjectId,
    validator(cancelOutboundBorrowingBatchSchema),
    borrowingController.cancelOutboundBorrowingBatch
);

router.post(
    '/',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validator(createBorrowingSchema),
    borrowingController.createBorrowing
);
router.get('/', borrowingController.getAllBorrowings);
router.get('/asset/:assetId', validateObjectId, borrowingController.getBorrowingByAsset);
router.get('/:id', validateObjectId, borrowingController.getBorrowingById);
router.patch(
    '/:id/return',
    authorize(...ROLE_GROUPS.MANAGEMENT),
    validateObjectId,
    validator(returnBorrowingSchema),
    borrowingController.returnBorrowing
);

export default router;
