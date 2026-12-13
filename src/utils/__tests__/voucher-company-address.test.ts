import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';
import ExcelJS from 'exceljs';
import { generateAssetDisposalXlsx } from '@/utils/generateAssetDisposalXlsx';
import { generateBorrowingHandoverXlsx } from '@/utils/generateBorrowingHandoverXlsx';
import { generateDistributionXlsx } from '@/utils/generateDistributionXlsx';
import { generateHistoryReport, generateImportTemplate, generateStockReport } from '@/utils/generateInventoryXlsx';
import { generateMaintenanceXlsx } from '@/utils/generateMaintenanceXlsx';
import { generatePurchaseOrderXlsx } from '@/utils/generatePurchaseOrderXlsx';
import { generatePurchaseRequestXlsx } from '@/utils/generatePurchaseRequestXlsx';
import { generateRangeDistributionXlsx } from '@/utils/generateRangeDistributionXlsx';
import { generateRangePurchaseOrdersXlsx } from '@/utils/generateRangePurchaseOrdersXlsx';
import { generateSupplyRequestXlsx } from '@/utils/generateSupplyRequestXlsx';
import { generateTechnicalPurchaseRequestXlsx } from '@/utils/generateTechnicalPurchaseRequestXlsx';
import { generateTransferStockOutXlsx } from '@/utils/generateTransferStockOutXlsx';

const expectedAddress = 'Địa chỉ: Thôn Thanh Vân 2, Xã Thanh Ba, Tỉnh Phú Thọ';
const plantName = 'Cơ Sở Phú Sơn';
const partnerAddress = 'Địa chỉ riêng của đối tác';
const minimum = { _id: '000000000000000000000001', items: [] };

test('exports the current company address on voucher and inventory letterheads', async (t) => {
    t.mock.method(axios, 'get', async () => {
        throw new Error('No external logo in tests');
    });
    const exports = [
        [
            'machine stock-out',
            () =>
                generateTransferStockOutXlsx({
                    ...minimum,
                    fromPlant: { name: plantName },
                    fromArea: 'Kho Phú Sơn',
                    toPlant: { name: 'Cơ Sở 1' },
                }),
            [0, 'A2'],
            [0, 'C8', plantName],
            [0, 'C9', 'Kho Phú Sơn'],
        ],
        ['material distribution', () => generateDistributionXlsx(minimum), [0, 'A2']],
        ['distribution summary', () => generateRangeDistributionXlsx([], '12/2026'), [0, 'A3']],
        ['supply request', () => generateSupplyRequestXlsx(minimum), [0, 'A2']],
        ['purchase request', () => generatePurchaseRequestXlsx(minimum), [0, 'A2']],
        ['technical purchase request', () => generateTechnicalPurchaseRequestXlsx(minimum), [0, 'A2']],
        ['purchase order', () => generatePurchaseOrderXlsx(minimum), [0, 'A2']],
        ['purchase order summary', () => generateRangePurchaseOrdersXlsx([], [], '12/2026'), [0, 'A2']],
        ['internal maintenance', () => generateMaintenanceXlsx(minimum), [0, 'A2']],
        ['external maintenance', () => generateMaintenanceXlsx({ ...minimum, repairMode: 'external' }), [0, 'A2']],
        ['machine disposal', () => generateAssetDisposalXlsx({ batch: minimum }), [0, 'B3'], [1, 'A2']],
        [
            'machine loan handover',
            () =>
                generateBorrowingHandoverXlsx({
                    batch: { plant: { name: plantName }, partnerAddress },
                    items: [],
                }),
            [0, 'A3'],
            [0, 'C10', partnerAddress],
        ],
        ['inventory input form', () => generateImportTemplate(), [0, 'A2']],
        ['inventory stock report', () => generateStockReport([], plantName), [0, 'A2']],
        ['inventory movement history', () => generateHistoryReport([], plantName), [0, 'A2']],
    ] satisfies [string, () => Promise<Uint8Array | ArrayBuffer>, ...[number, string, string?][]][];

    for (const [name, generate, ...checks] of exports) {
        await t.test(name, async () => {
            const wb = new ExcelJS.Workbook();
            const bytes = await generate();
            await wb.xlsx.load(bytes instanceof Uint8Array ? Uint8Array.from(bytes).buffer : bytes);
            for (const [sheet, cell, expected = expectedAddress] of checks) {
                assert.equal(wb.worksheets[sheet]?.getCell(cell).value, expected);
            }
            for (const sheet of wb.worksheets) {
                sheet.eachRow((row) =>
                    row.eachCell((cell) => {
                        if (typeof cell.value === 'string') assert.doesNotMatch(cell.value, /Khu 23|Hanh Cù/i);
                    })
                );
            }
        });
    }
});
