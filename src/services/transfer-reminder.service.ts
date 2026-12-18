import { CronJob } from 'cron';
import Transfer from '@/models/Transfer';
import { transferProgress } from '@/utils/transferWorkflow';
import { notifyTransfer } from './transfer.service';

export async function remindLateTransfers() {
    const filter = {
        workflowVersion: 2,
        status: 'approved',
        isDeleted: { $ne: true },
        expectedAt: { $lt: new Date() },
        reminderAt: null,
        sourceSnapshots: { $elemMatch: { receivedAt: null, closedAt: null } },
    };
    // Claim once across server replicas. Receipt and claim both match the same order document.
    for (let i = 0; i < 100; i++) {
        const order = await Transfer.findOneAndUpdate(
            filter,
            { $set: { reminderAt: new Date() } },
            { returnDocument: 'after', timestamps: false }
        ).lean();
        if (!order) break;
        const p = transferProgress(order);
        await notifyTransfer(
            order,
            'Quá hạn nhận máy',
            [
                order.code,
                order.sourceName,
                '→',
                order.destinationName,
                '·',
                p.waiting,
                'chờ xuất ·',
                p.inTransit,
                'đang đi',
            ].join(' ')
        );
    }
}
export function startTransferReminders() {
    const tick = () => {
        void remindLateTransfers().catch((error) => console.error('[TransferReminder]', error));
    };
    new CronJob('0 */15 * * * *', tick, null, true, 'Asia/Ho_Chi_Minh');
    tick();
}
