import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import {
    applyKitReturns,
    kitOutstanding,
    kitPartsForBorrowing,
    mergeKitLines,
    type KitDraftLine,
} from '@/utils/borrowingKit';
import { generateTransferStockOutXlsx } from '@/utils/generateTransferStockOutXlsx';
import { generateBorrowingHandoverXlsx } from '@/utils/generateBorrowingHandoverXlsx';
import { isAssetStatusBlockedForTransfer } from '@/utils/transferEligibility';
import { returnBorrowingKitSchema, saveBorrowingKitSchema } from '@/validations/borrowing-kit.validation';

const first = '000000000000000000000001';
const second = '000000000000000000000002';
const members = new Map([
    [first, 'active'],
    [second, 'active'],
]);
const empty = new Set<string>();
const draft: KitDraftLine = {
    id: '30658bbc-c132-4f45-ab3d-994ae2c20aa7',
    name: 'Phễu',
    unit: 'Cái',
    expected: 16,
    sourceRow: '7',
    allocations: [
        { borrowingId: first, quantity: 9 },
        { borrowingId: second, quantity: 5 },
        { borrowingId: null, quantity: 1 },
    ],
};
const receipt = (lines = mergeKitLines([], [draft], members, empty)) => ({
    version: 1,
    lines,
    updatedAt: new Date().toISOString(),
});

test('records 15/16 without guessing individual allocations or sending shared parts with a machine', () => {
    assert.equal(saveBorrowingKitSchema.safeParse({ version: 0, lines: [draft] }).success, true);
    const kit = receipt();
    assert.equal(
        kit.lines[0].allocations.reduce((n, a) => n + a.quantity, 0),
        15
    );
    assert.equal(kitPartsForBorrowing(kit, first)[0].onHand, 9);
    assert.equal(kitPartsForBorrowing(kit, second)[0].onHand, 5);
    assert.equal(isAssetStatusBlockedForTransfer('borrowing'), false);
    assert.equal(isAssetStatusBlockedForTransfer('returned_to_partner'), true);
});

test('rejects invalid quantities, duplicate allocations, and machines from another lot', () => {
    assert.throws(() => mergeKitLines([], [{ ...draft, expected: 10 }], members, empty), /vượt số/);
    assert.throws(
        () =>
            mergeKitLines(
                [],
                [{ ...draft, allocations: [...draft.allocations, draft.allocations[0]] }],
                members,
                empty
            ),
        /hai lần/
    );
    assert.throws(
        () => mergeKitLines([], [{ ...draft, allocations: [{ borrowingId: 'other', quantity: 1 }] }], members, empty),
        /không thuộc/
    );
    assert.equal(saveBorrowingKitSchema.safeParse({ version: 0, lines: [{ ...draft, expected: 2.5 }] }).success, false);
    assert.equal(
        returnBorrowingKitSchema.safeParse({
            version: 1,
            returnedAt: 'someday',
            entries: [{ lineId: draft.id, borrowingId: first, quantity: 1 }],
        }).success,
        false
    );
});

test('locks allocations during transfer, preserves amounts already returned and prevents over-return', () => {
    const lines = receipt().lines;
    const entry = { lineId: draft.id, borrowingId: first, quantity: 3 };
    assert.throws(() => applyKitReturns(lines, [entry], new Set([first])), /điều chuyển/);
    assert.throws(
        () => mergeKitLines(lines, [{ ...draft, allocations: draft.allocations.slice(1) }], members, new Set([first])),
        /điều chuyển/
    );
    const returned = applyKitReturns(lines, [entry], empty);
    assert.equal(lines[0].allocations[0].returned, 0);
    assert.equal(kitPartsForBorrowing(receipt(returned), first)[0].onHand, 6);
    assert.throws(
        () =>
            mergeKitLines(returned, [{ ...draft, allocations: [{ borrowingId: first, quantity: 2 }] }], members, empty),
        /thấp hơn/
    );
    assert.equal(mergeKitLines(returned, [draft], members, empty)[0].allocations[0].returned, 3);
    assert.throws(() => applyKitReturns(returned, [{ ...entry, quantity: 7 }], empty), /vượt số/);
    const more = applyKitReturns(
        returned,
        [
            { ...entry, quantity: 6 },
            { ...entry, borrowingId: second, quantity: 5 },
        ],
        empty
    );
    assert.equal(kitOutstanding(receipt(more)), true);
    assert.equal(
        kitOutstanding(receipt(applyKitReturns(more, [{ ...entry, borrowingId: null, quantity: 1 }], empty))),
        false
    );
});

test('includes saved kit allocations on the handover and on the transfer snapshot', async () => {
    const handover = await generateBorrowingHandoverXlsx({
        batch: { code: 'BM-TEST' },
        kit: receipt(),
        items: [
            { id: first, asset: { machineCode: 'BONG-01' } },
            { id: second, asset: { machineCode: 'BONG-02' } },
        ],
    });
    const transfer = await generateTransferStockOutXlsx({
        assets: [{ id: first, machineCode: 'BONG-01', name: 'Máy bông' }],
        sourceSnapshots: [
            { assetId: first, machineCode: 'BONG-01', kitParts: [{ name: 'Phễu', unit: 'Cái', quantity: 9 }] },
        ],
    });
    const read = async (bytes: Buffer) => {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(Uint8Array.from(bytes).buffer);
        return wb.worksheets[0].getSheetValues().flat().join(' ');
    };
    assert.match(await read(handover), /ĐỐI CHIẾU LINH KIỆN.*16 \/ 15 \/ 0 \/ 15.*Chưa phân bộ/);
    assert.match(await read(transfer), /BONG-01: Phễu · 9 Cái/);
    assert.doesNotMatch(await read(transfer), /BONG-02|Chưa phân bộ/);
});
