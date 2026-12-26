import ExcelJS from 'exceljs';
import type { ExecutiveReport } from '../services/material-executive';
import { money } from '../services/material-ledger';

const kinds = { received: 'Mua thực nhận', refund: 'Trả NCC', internal: 'Cấp nội bộ', transfer: 'Cấp cơ sở' };
const stamp = (d: Date) => new Date(+d + 7 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
export async function exportCosts(data: ExecutiveReport) {
    const book = new ExcelJS.Workbook();
    const { month, previousMonth, endDate, previousEnd } = data.period;
    const sheet = (name: string, headings: string[], widths: number[]) => {
        const s = book.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1, xSplit: 1 }] });
        s.columns = headings.map((header, i) => ({ header, width: widths[i] || 20 }));
        const row = s.getRow(1);
        row.height = 24;
        row.eachCell((cell) => {
            cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF135B64' } };
        });
        s.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: headings.length } };
        return s;
    };
    const summary = sheet(
        'Tổng hợp',
        ['Chỉ tiêu (đồng)', month, previousMonth, 'Chênh lệch', 'Thay đổi'],
        [38, 26, 26]
    );
    const { current, previous } = data.summary;
    const change = (a: number, b: number) => [money(a - b), b > 0 ? money(a - b) / b : 'Không có nền dương'];
    const metrics = {
        received: kinds.received,
        refund: kinds.refund,
        net: 'Mua thuần gồm VAT',
        internal: kinds.internal,
        transfer: kinds.transfer,
        issued: 'Tổng giá trị cấp',
        unpriced: 'Số dòng giá trị 0 cần rà',
        legacy: 'Số dòng dữ liệu cũ',
    };
    for (const key of Object.keys(metrics) as (keyof typeof metrics)[]) {
        summary.addRow([metrics[key], current[key], previous[key], ...change(current[key], previous[key])]);
    }
    summary.getColumn(5).numFmt = '0.0%';
    summary.getRow(4).font = { bold: true };
    summary.addRow(['Đến lúc (giờ Việt Nam)', stamp(endDate), stamp(previousEnd)]);
    summary.addRow(['Cơ sở hưởng / nhận cấp', data.scope]);
    summary.addRow(['Mua thuần = thực nhận trừ trả NCC. Giá trị cấp không cộng vào tiền mua.']);
    summary.addRow(['Tổ trưởng chỉ gồm cấp nội bộ. Phân loại theo danh mục hiện tại.']);
    for (const [title, rows] of [
        ['Vật tư', data.materials],
        ['Cơ sở', data.plants],
        ['Phân loại', data.categories],
        ['Nơi mua', data.buyers],
        ['Tổ trưởng', data.teams],
    ] as const) {
        const team = title === 'Tổ trưởng';
        const buyer = title === 'Nơi mua';
        const s = sheet(
            title,
            [
                'Tên',
                team ? 'Cơ sở' : 'Mã',
                ...(team ? [] : ['Mua thuần', 'Mua kỳ trước', 'Chênh mua', '% mua']),
                ...(buyer ? [] : ['Giá trị cấp', 'Cấp kỳ trước', 'Chênh cấp', '% cấp']),
            ],
            [40, 26]
        );
        for (const { name, code, current: a, previous: b } of rows) {
            s.addRow([
                name,
                code,
                ...(team ? [] : [a.net, b.net, ...change(a.net, b.net)]),
                ...(buyer ? [] : [a.issued, b.issued, ...change(a.issued, b.issued)]),
            ]);
        }
        s.getColumn(6).numFmt = '0.0%';
        if (!team && !buyer) s.getColumn(10).numFmt = '0.0%';
    }
    const lines = sheet(
        'Đối chiếu',
        [
            'Kỳ',
            'Ngày',
            'Loại',
            'Chứng từ',
            'Nơi mua / xuất',
            'Cơ sở hưởng / nhận',
            'Tổ trưởng',
            'Nhà cung cấp',
            'Mã',
            'Vật tư',
            'Phân loại',
            'Số lượng',
            'ĐVT',
            'Đơn giá gốc',
            'VAT (%)',
            'SL quy đổi',
            'ĐVT kho',
            'Mua thuần (+/-)',
            'Giá trị cấp',
            'Lưu ý',
        ],
        [14, 16, 20, 36, 24, 24, 28, 36, 18, 38, 24, 14, 12, 18, 12, 16, 14, 22, 22, 40]
    );
    for (const e of data.entries) {
        lines.addRow([
            e.previous ? previousMonth : month,
            e.date,
            kinds[e.kind],
            e.reference,
            e.source,
            e.plant,
            e.team,
            e.supplier,
            e.code,
            e.material,
            e.category,
            e.quantity,
            e.unit,
            e.unitPrice,
            e.vat,
            e.stockQuantity,
            e.stockUnit,
            e.kind === 'received' ? e.amount : e.kind === 'refund' ? -e.amount : null,
            e.kind === 'internal' || e.kind === 'transfer' ? e.amount : null,
            [e.unpriced && 'Giá trị 0', e.legacy && 'Dữ liệu cũ'].filter(Boolean).join('; '),
        ]);
    }
    for (const s of book.worksheets)
        s.eachRow((row) =>
            row.eachCell((cell) => {
                if (typeof cell.value === 'number' && cell.numFmt !== '0.0%')
                    cell.numFmt = Number.isInteger(cell.value) ? '#,##0' : '#,##0.00';
            })
        );
    return Buffer.from(await book.xlsx.writeBuffer());
}
