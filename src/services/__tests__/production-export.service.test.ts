import assert from 'node:assert/strict';
import test from 'node:test';
import { buildProductionWorkbook } from '@/services/production-export.service';

const detail = {
    id: 'day-1',
    plantName: 'Cơ sở 1',
    productionDate: '2026-07-18',
    status: 'locked',
    updatedAt: '2026-07-18T11:00:00.000Z',
    // Nhãn "8h" nhưng ca thật là 7h-8h — đúng cách xưởng đặt tên (báo lúc 8h cho giờ vừa xong).
    timeSlots: [{ key: '08:00', label: '8h', startMinute: 420, endMinute: 480, kind: 'regular', isActive: true }],
    lines: [
        {
            lineId: 'line-1',
            lineCode: 'CM1',
            leaderName: 'Nguyệt',
            sortOrder: 1,
            workerCount: 10,
            totalTarget: 100,
            totalActual: 90,
            achievementPercent: 90,
            totalAmount: 900_000,
            averageIncome: 90_000,
            runs: [
                {
                    id: 'run-1',
                    planAllocationId: 'allocation-1',
                    itemCode: '416',
                    itemName: 'Mã 416',
                    unit: 'SP',
                    unitPriceSnapshot: 10_000,
                    hourlyQuota: 100,
                },
            ],
            entries: [{ runId: 'run-1', slotKey: '08:00', quantity: 90, amount: 900_000 }],
            slotValues: [{ key: '08:00', runId: 'run-1', target: 100, actual: 90, reported: true }],
            qcSlotValues: [
                {
                    key: '08:00',
                    reported: true,
                    totalQuantity: 120,
                    passedQuantity: 114,
                    defectQuantity: 6,
                    defectRate: 5,
                    updatedByName: 'QC Lan',
                    updatedAt: '2026-07-18T02:15:00.000Z',
                    note: 'Kiểm cả hàng tồn',
                },
            ],
            operationSlotValues: [
                {
                    key: '08:00',
                    trackId: 'track-1',
                    itemCode: '416',
                    operationCode: 'TRA-CO',
                    operationName: 'Tra cổ',
                    unit: 'SP',
                    target: 80,
                    actual: 75,
                    required: true,
                    due: true,
                    reported: true,
                    transition: false,
                    updatedByName: 'Tổ trưởng A',
                    updatedAt: '2026-07-18T02:10:00.000Z',
                },
            ],
        },
    ],
    summary: {
        itemCount: 1,
        totalTarget: 100,
        totalActual: 90,
        totalAmount: 900_000,
        averageIncome: 90_000,
    },
};

test('xuất workbook báo cáo ngày khớp mẫu công ty và đúng khổ in', async () => {
    const workbook = await buildProductionWorkbook({ detail });

    assert.deepEqual(
        workbook.worksheets.map((sheet) => sheet.name),
        ['BC NGAY', 'NHAP LIEU', 'QC THEO GIO', 'CONG DOAN THEO GIO']
    );
    const bc = workbook.getWorksheet('BC NGAY');
    assert.equal(bc?.pageSetup.paperSize, 9);
    // Letterhead + tiêu đề đúng vị trí mẫu
    assert.ok(String(bc?.getCell('A1').value).includes('MAY XUẤT KHẨU HẢI ĐĂNG'));
    assert.equal(bc?.getCell('A2').value, 'Địa chỉ: Thôn Thanh Vân 2, Xã Thanh Ba, Tỉnh Phú Thọ');
    assert.equal(bc?.getCell('A4').value, 'BÁO CÁO SẢN LƯỢNG NGÀY');
    assert.equal(bc?.getCell('B6').value, '18/07/2026');
    // Header bảng chuyền
    assert.equal(bc?.getCell('A8').value, 'Chuyền');
    assert.equal(bc?.getCell('H8').value, 'TN BQ (đ/người)');
    // Dòng dữ liệu + TỔNG
    assert.equal(bc?.getCell('A9').value, 'CM1');
    assert.equal(bc?.getCell('E9').value, 90);
    assert.equal(bc?.getCell('A10').value, 'TỔNG');
    assert.equal(bc?.getCell('E10').value, 90);
    // Khối theo khung giờ + chữ ký phải có mặt
    const flat = (bc?.getSheetValues() as any[]).flat().filter((v) => typeof v === 'string');
    assert.ok(flat.includes('SẢN LƯỢNG THỰC TẾ TOÀN XƯỞNG THEO KHUNG GIỜ'));
    assert.ok(flat.includes('NGƯỜI LẬP BIỂU'));
    assert.ok(flat.includes('GIÁM ĐỐC CƠ SỞ'));

    assert.equal(workbook.getWorksheet('NHAP LIEU')?.pageSetup.fitToWidth, 1);
    const qc = workbook.getWorksheet('QC THEO GIO');
    assert.equal(qc?.getCell('A5').value, 'Ngày kiểm');
    assert.equal(qc?.getCell('D5').value, 'Tổng kiểm');
    assert.equal(qc?.getCell('D6').value, 120);
    assert.equal(qc?.getCell('E6').value, 114);
    assert.equal(qc?.getCell('F6').value, 6);
    assert.equal(qc?.getCell('H6').value, 'QC Lan');
    const operations = workbook.getWorksheet('CONG DOAN THEO GIO');
    assert.equal(operations?.getCell('E6').value, 'TRA-CO');
    assert.equal(operations?.getCell('H6').value, 80);
    assert.equal(operations?.getCell('I6').value, 75);
    assert.ok((await workbook.xlsx.writeBuffer()).byteLength > 5_000);
});

test('cột khung giờ dùng dải "7-8h" tính từ mốc phút, không dùng nhãn điểm đã lưu', async () => {
    const workbook = await buildProductionWorkbook({ detail });

    // Khối "SẢN LƯỢNG THỰC TẾ TOÀN XƯỞNG THEO KHUNG GIỜ": hàng ngay dưới tiêu đề khối
    const bc = workbook.getWorksheet('BC NGAY');
    const values = (bc?.getSheetValues() as any[]) || [];
    const titleRow = values.findIndex(
        (row) => Array.isArray(row) && row.includes('SẢN LƯỢNG THỰC TẾ TOÀN XƯỞNG THEO KHUNG GIỜ')
    );
    assert.ok(titleRow > 0, 'phải có khối sản lượng theo khung giờ');
    assert.equal(bc?.getCell(titleRow + 1, 1).value, '7-8h');
    assert.equal(bc?.getCell(titleRow + 1, 2).value, 'Tổng');

    // Sổ NHAP LIEU cũng dùng cùng nhãn dải
    const ledger = workbook.getWorksheet('NHAP LIEU');
    assert.equal(ledger?.getCell(5, 9).value, '7-8h');
});
