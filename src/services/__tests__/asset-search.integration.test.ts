import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request, Response } from 'express';
import ExcelJS from 'exceljs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import Asset from '@/models/Asset';
import Brand from '@/models/Brand';
import Plant from '@/models/Plant';
import { getAllAssets, exportAssets } from '../asset.service';
import { assetQueryTool, runAssetAssistant } from '../ai-asset-assistant.service';
import { aiProviderService } from '../ai/ai-provider.service';

const load = async <T>(query: Request['query'], handler = getAllAssets) => {
    let payload: T;
    const capture = (value: unknown) => {
        payload = value as T;
    };
    const res = { status: () => res, setHeader: () => {}, json: capture, send: capture };
    await handler({ query } as Request, res as unknown as Response, () => {});
    return payload!;
};

test('danh sách, số đếm, trợ lý và Excel lọc cùng số kim trước khi phân trang', async (t) => {
    const db = await MongoMemoryServer.create();
    t.after(async () => {
        await mongoose.disconnect();
        await db.stop();
    });
    await mongoose.connect(db.getUri('asset_search'));
    const cs1 = new mongoose.Types.ObjectId(),
        ps = new mongoose.Types.ObjectId();
    const brandId = new mongoose.Types.ObjectId();
    await Brand.collection.insertOne({ _id: brandId, name: 'Juki' });
    await Plant.collection.insertMany([
        { _id: cs1, name: 'Cơ sở 1', code: 'CS1' },
        { _id: ps, name: 'Phú Sơn', code: 'PS' },
    ]);
    const base = { plantId: cs1, brandId, area: 'Kho', type: 'Máy may', status: 'active' };
    await Asset.insertMany([
        { ...base, name: 'Máy 1 kim', machineCode: '1K-JUKI-HD-002', serial: '120049', type: 'Máy 2 kim' },
        { ...base, name: 'Máy 12 kim', machineCode: '12K-JUKI-HD-001' },
        { ...base, name: 'Máy 2 kim', machineCode: '2K-JUKI-HD-001' },
        { ...base, name: 'Máy 2K móc xích', machineCode: '2KMX-JUKI-HD-002' },
        { ...base, name: 'Máy may', machineCode: '2K-JUKI-HD-003', type: 'Máy 2 kim', plantId: ps },
        { ...base, name: 'Máy 2 kim', machineCode: '2K-JUKI-HD-004', status: 'storage' },
        { ...base, name: 'Máy 2 kim', machineCode: '2K-JUKI-HD-005', isDeleted: true },
    ]);
    const query = { search: 'Máy 2 kim', plantId: String(cs1), status: 'active' };
    const expected = ['2K-JUKI-HD-001', '2KMX-JUKI-HD-002'];
    const page = (page: string) =>
        load<{ total: number; totalPages: number; data: { machineCode: string }[] }>({
            ...query,
            sort: 'machineCode',
            page,
            limit: '1',
        });
    const first = await page('1'),
        second = await page('2');
    assert.equal(first.total, 2);
    assert.equal(first.totalPages, 2);
    assert.deepEqual(
        [...first.data, ...second.data].map((a) => a.machineCode),
        expected
    );
    const ai = await assetQueryTool({ search: '2 kim', plantName: 'Cơ sở 1', status: ['active'] });
    assert.equal(ai.count, first.total);
    assert.deepEqual(ai.items.map((a) => a.machineCode).sort(), expected);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await load<Parameters<typeof book.xlsx.load>[0]>(query, exportAssets));
    const sheet = book.worksheets[0];
    assert.equal(sheet.rowCount, 3);
    assert.deepEqual([sheet.getCell('B2').value, sheet.getCell('B3').value].sort(), expected);

    // Khi số cơ sở trùng với số kim, bỏ tên cơ sở không được làm mất điều kiện số kim.
    t.mock.method(aiProviderService, 'generateJson', async () => ({
        provider: 'test',
        data: {
            intent: 'count',
            filters: { search: 'Máy 1 kim Juki Cơ sở 1', plantName: 'Cơ sở 1', brandName: 'Juki' },
        },
    }));
    const result = await runAssetAssistant([{ role: 'user', content: 'Cơ sở 1 có bao nhiêu máy 1 kim Juki?' }]);
    assert.equal(result.count, 1);
    assert.equal(result.items[0].machineCode, '1K-JUKI-HD-002');
});
