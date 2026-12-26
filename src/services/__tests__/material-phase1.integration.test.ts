import assert from 'node:assert/strict';
import { before, after, beforeEach, test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import ExcelJS from 'exceljs';
import { comparisonWindow, executiveReport } from '../material-executive';
import '@/models/User';
import Plant from '@/models/Plant';
import Supplier from '@/models/Supplier';
import Material from '@/models/Material';
import PurchaseOrder from '@/models/PurchaseOrder';
import ReturnRecord from '@/models/ReturnRecord';
import Shortage from '@/models/PurchaseShortage';
import Inventory from '@/models/InventoryStock';
import StockTransaction from '@/models/StockTransaction';
import Distribution from '@/models/DistributionRecord';
import { createReturnRecord } from '../return-record.service';
import { receivePurchaseOrder, linkPurchaseOrderItemMaterial } from '../purchase-order.service';
import { updateDistributionRecord, createInternalDistributionRecord, getQuickIssueOptions, getAllDistributionRecords } from '../distribution.service';
import { quickIssueSchema } from '@/validations/distribution.validation';
import Campaign from '@/models/MaterialUsageCampaign';
import Assignment from '@/models/MaterialCustodyAssignment';
import { randomUUID } from 'node:crypto';
import * as reports from '../material.service';
import { buildFacilityCostReport } from '../report.service';
import { periodRange, reportBound } from '../material-ledger';
import { purchaseOrderRepository } from '@/repositories/purchase-order.repository';
import { computeCostByPlant } from '../variance.service';
import { createPurchaseOrder, confirmPurchaseOrder } from '../purchase-order.service';
import { purchaseUnits } from '../material-policy';
import PurchaseRequest from '@/models/PurchaseRequest';

const id = () => new mongoose.Types.ObjectId();
const main = id(), ps = id(), user = id(), supplier = id(), mat = id();
const feb = { startDate: '2026-02-01', endDate: '2026-02-28' };
const jan = { startDate: '2026-01-01', endDate: '2026-01-31' };
let db: MongoMemoryReplSet;
before(async () => {
    process.env.MAIN_PLANT_ID = String(main);
    process.env.PROCUREMENT_PLANT_IDS = [main, ps].join(',');
    db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(db.getUri('phase1_materials'));
    await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
});
after(async () => {
    await mongoose.disconnect();
    if (db) await db.stop();
});
beforeEach(async () => {
    for (const c of Object.values(mongoose.connection.collections)) await c.deleteMany({});
    await Plant.collection.insertMany([{ _id: main, name: 'CS1', code: 'CS1' }, { _id: ps, name: 'Phú Sơn', code: 'PS' }]);
    await Supplier.create({ _id: supplier, name: 'Test supplier' });
    await Material.create({ _id: mat, code: 'M1', name: 'Kim', unit: 'cái', trackInventory: true });
});
const call = async (handler: any, body: any = {}, orderId?: any, query: any = {}, plantId = ps) => {
    let data: any;
    const res = { setHeader: () => {}, status: () => res, json: (r: any) => { data = r; }, send: (b: any) => { data = b; } };
    await handler({ body, query, role: 'director', user: { plantId }, userId: String(user),
        params: { id: orderId?.toString(), index: '0' } }, res, () => {});
    return data;
};
const line = { materialId: mat, materialName: 'Kim', supplierId: supplier, plantId: ps, unit: 'cái',
    quantityOrdered: 100, unitPrice: 1000, vatRate: 10, totalWithVat: 110000 };
const order = (code: string, other: any = {}) => PurchaseOrder.create({
    orderCode: code, plantId: ps, status: 'ordered', items: [line], ...other,
});
const receive = (po: any, qty: number, at: string, extra = {}) =>
    call(receivePurchaseOrder, { receivedAt: at, items: [{ index: 0, quantityReceived: qty }], ...extra }, po._id);
const giveBack = (po: any, qty: number, at: string, plantId = ps) =>
    call(createReturnRecord, { purchaseOrderId: po._id, returnedAt: at, items: [{ materialId: mat, quantityReturned: qty }] },
        undefined, {}, plantId);
const report = (query: any, fn: any = reports.getMaterialReportsSummary) => call(fn, {}, undefined, query);

test('executive month uses Vietnam time, partial cutoff, leap day and closed periods', () => {
    const now = new Date('2024-03-31T08:23:00Z');
    assert.equal(comparisonWindow(undefined, now).previousEnd.toISOString(), '2024-02-29T16:59:59.999Z');
    assert.equal(comparisonWindow('2024-02', now).endDate.toISOString(), '2024-02-29T16:59:59.999Z');
    assert.equal(comparisonWindow(undefined, new Date('2025-12-31T17:10Z')).previousEnd.toISOString(), '2025-11-30T17:10:00.000Z');
    assert.throws(() => comparisonWindow('2024-04', now));
    assert.throws(() => comparisonWindow('2024-00', now));
});

test('executive separates returns, receipts and issues by destination and holder, reconciles Excel', async () => {
    const po = await order('EXEC', { items: [{ ...line, quantityOrdered: 60, totalWithVat: 66000 }] });
    await receive(po, 60, '2026-01-05');
    await giveBack(po, 10, '2026-02-10');
    const issue = { distributedAt: new Date('2026-01-31T17:01:00Z'), fromPlantId: main, toPlantId: ps,
        status: 'confirmed', items: [{ ...line, quantity: 20, totalWithVat: 22000.12 }] };
    await Distribution.create({ ...issue, distributionCode: 'EXT' });
    await Distribution.create({ ...issue, distributionCode: 'INT', distributionType: 'internal_issue', fromPlantId: ps,
        holderType: 'team', holderName: 'Lan', targetLine: 'CM1' });
    await Distribution.create({ ...issue, distributionCode: 'NO', distributionType: 'internal_issue', fromPlantId: ps,
        requesterName: 'Lan', items: [{ materialId: mat, quantity: 2 }] });
    const query = { month: '2026-02', plantId: String(ps) };
    const result = await report(query, executiveReport);
    assert.equal(result.summary.previous.net, 66000);
    assert.equal(result.summary.current.net, -11000);
    assert.equal(result.summary.current.issued, 44000.24);
    assert.equal(result.summary.current.unpriced, 1);
    assert.equal(result.teams.length, 2);
    assert.equal(result.teams.find((t:any) => t.name === 'Lan · CM1').current.internal, 22000.12);
    assert.equal(result.entries.find((e:any) => e.reference === 'EXT').source, 'CS1');
    assert.equal((await report({ ...query, plantId: String(main) }, executiveReport)).entries.length, 0);
    await assert.rejects(report({ ...query, plantId: 'bad' }, executiveReport));
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await report({ ...query, format: 'xlsx' }, executiveReport));
    assert.equal(book.getWorksheet('Tổng hợp')!.getCell('B4').value, -11000);
    assert.equal(book.getWorksheet('Đối chiếu')!.rowCount, 6);
});
const stock = async (plantId = ps) => (await Inventory.collection.findOne({ plantId, materialId: mat }))?.currentStock;

test('split receipts, non-receipts and returns reconcile by VN month in API and Excel', async () => {
    const po = await order('P1', { items: [line, { ...line, lineStatus: 'cancelled' }] });
    await order('D1', { status: 'draft', createdAt: new Date('2026-01-10') });
    await order('P2', { orderedAt: new Date('2026-01-10') });
    await receive(po, 60, '2026-01-31T16:59:59.999Z');
    await receive(po, 40, '2026-01-31T17:00:00.000Z');
    assert.equal(await stock(), 100);
    assert.equal((await report(jan)).totalPurchaseCost, 66000);
    await assert.rejects(giveBack(po, 10, '2026-02-10', main));
    await giveBack(po, 10, '2026-02-10');
    assert.equal(await stock(), 90);
    assert.equal(await stock(main), undefined);
    const summary = await report(feb);
    assert.equal(summary.totalPurchaseCost, 44000);
    assert.equal(summary.totalNetPurchaseCost, 33000);
    assert.equal(summary.totalRefund, 11000);
    assert.equal(summary.legacyReceiptCount, 0);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await report(feb, reports.exportMaterialReportExcel));
    assert.equal(book.getWorksheet('Tong quan vat tu')?.getCell('B6').value, 33000);
    assert.equal(book.getWorksheet('Nhận và trả NCC')?.rowCount, 3);
    assert.equal((await report(feb, reports.getMaterialReportBySupplier))[0].totalAmount, 33000);
    assert.equal((await report(feb, reports.getMaterialPriceComparisonReport))[0].netActual, 33000);
    assert.equal((await report(feb, reports.getMaterialCostByPeriodReport))[0].totalAmount, 33000);
    assert.equal((await report(feb, reports.getMaterialCostByPeriodReport))[0].grossAmount, 44000);
    assert.equal((await report(jan, reports.getMaterialPriceComparisonReport))[0].receivedAt, '2026-01-31T16:59:59.999Z');
    await assert.rejects(giveBack(po, 91, '2026-02-15'));
    assert.equal(await stock(), 90);
    assert.equal(await StockTransaction.countDocuments({ relatedType: 'supplier_return' }), 1);
});
test('a February return against January receipts can result in a negative month, never negative stock', async () => {
    const po = await order('P1');
    await receive(po, 100, '2026-01-02');
    const attempts = await Promise.allSettled([giveBack(po, 70, '2026-02-01'), giveBack(po, 70, '2026-02-01')]);
    assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
    assert.equal(await ReturnRecord.countDocuments(), 1);
    assert.equal(await stock(), 30);
    assert.equal((await report(jan)).totalNetPurchaseCost, 110000);
    assert.equal((await report(feb)).totalNetPurchaseCost, -77000);
    assert.equal((await report(feb, reports.getMaterialCostByPeriodReport))[0].totalAmount, -77000);
    assert.equal((await report(feb, reports.getTopMaterials)).length, 0);
});
test('compensation stays in original warehouse and is not stocked again when linking the catalog', async () => {
    const original = await order('A');
    const delivery = await order('B');
    const foreign = await order('C', { plantId: main });
    await receive(original, 60, '2026-01-15');
    const missing = await Shortage.findOne({ originalPurchaseOrderId: original._id });
    const extra = { shortageAllocations: [{ shortageId: missing!._id, quantityReceived: 40 }] };
    await assert.rejects(call(receivePurchaseOrder, { ...extra, receivedAt: '2026-02-15', items: [] }, foreign._id, {}, main));
    await receive(delivery, 5, '2026-02-15', extra);
    assert.equal(await stock(), 105);
    await call(linkPurchaseOrderItemMaterial, { materialId: String(mat) }, original._id);
    assert.equal(await stock(), 105);
    assert.equal((await report(feb)).totalPurchaseCost, 49500);
});
test('facility total counts actual buyer once, independent from beneficiary, distribution uses issue date', async () => {
    const po = await order('PS');
    const other = await order('MAIN', { plantId: main });
    await receive(po, 100, '2026-02-01');
    await call(receivePurchaseOrder, { receivedAt: '2026-02-01', items: [{index: 0, quantityReceived: 100}] }, other._id, {}, main);
    const issue = { createdAt: new Date('2026-01-01'), distributedAt: new Date('2026-01-31T17:01:00Z'),
        fromPlantId: main, toPlantId: ps, status: 'confirmed', items: [{ ...line, quantity: 20, totalWithVat: 22000 }] };
    await Distribution.create({ ...issue, distributionCode: 'INT', fromPlantId: ps, distributionType: 'internal_issue' });
    const external = await Distribution.create({ ...issue, distributionCode: 'EXT' });
    await assert.rejects(call(updateDistributionRecord, { items: [{ index: 0, unitPrice: 250 }] }, external._id, {}, main));
    const result = await buildFacilityCostReport({ groupBy: 'month', startDate: reportBound(feb.startDate), endDate: reportBound(feb.endDate, true) });
    assert.equal(result.summary.totalFacilityCost, 132000);
    const executive = await report({ month: '2026-02', plantId: String(ps) }, executiveReport);
    assert.equal(executive.plants.length, 1);
    assert.equal(executive.plants[0].current.net, 220000);
    assert.equal(executive.buyers.length, 2);
    assert.equal(executive.buyers.find((r: any) => r.key === String(main)).current.net, 110000);
    assert.equal(executive.summary.current.net, 220000);
    assert.equal(executive.summary.current.issued, 44000);
    assert.equal((await report(feb)).totalDistributionCost, 44000);
    assert.equal((await report(jan)).totalDistributionCost, 0);
    const issues = await report({ ...feb, groupBy: 'day' }, reports.getDistributionCostReport);
    assert.equal(issues.byPeriod[0].period, '2026-02-01');
    assert.equal(issues.byPeriod[0].totalWithVat, 44000);
    assert.equal(periodRange('month', new Date('2026-01-31T17:01:00Z')).start.toISOString(), '2026-01-31T17:00:00.000Z');
});

test('replaying partial receipt, internal issue or partial return never posts a second time', async () => {
    const po = await order('P1');
    const requestId = '19f3fa5c-c40a-4fb3-9a89-9eb0eda1d2e1';
    await receive(po, 10, '2026-02-10', { requestId });
    await assert.rejects(receive(po, 10, '2026-02-10', { requestId }), /đã được ghi nhận/);
    await receive(po, 90, '2026-02-10');
    const payload = { requestId, purchaseOrderId: po._id, items: [{materialId: mat, quantityReturned: 5}] };
    await call(createReturnRecord, payload);
    await assert.rejects(call(createReturnRecord, payload), /đã được ghi nhận/);
    const issue = { requestId, requesterName: 'Test', items: [{ materialId: mat, quantity: 4 }] };
    await call(createInternalDistributionRecord, issue);
    await assert.rejects(call(createInternalDistributionRecord, issue), /đã được ghi nhận/);
    assert.equal(await stock(), 91);
});
test('original order line sets price and VAT; ambiguity, tampering and insufficient stock roll back', async () => {
    const po = await order('P1', { items: [line, { ...line, unitPrice: 2000, vatRate: 8 }] });
    await call(receivePurchaseOrder, { receivedAt: '2026-02-01',
        items: [0,1].map(index => ({ index, quantityReceived: 100 })) }, po._id);
    const attempt = (extra: any) => call(createReturnRecord, { purchaseOrderId: po._id, returnedAt:'2026-02-04',
        items: [{ materialId: mat, quantityReturned: 2, ...extra }] });
    await assert.rejects(attempt({}), /đúng dòng/);
    await assert.rejects(attempt({sourceItemIndex: 1, unitPrice: 1000}), /không khớp/);
    const record = await attempt({sourceItemIndex: 1});
    assert.equal(record.totalRefundWithVat, 4320);
    assert.equal((await report(feb)).totalNetPurchaseCost, 321680);
    await Inventory.collection.updateOne({ plantId: ps }, { $set: { currentStock: 1 } });
    await assert.rejects(attempt({sourceItemIndex: 1}), /khong du/);
    assert.equal(await ReturnRecord.countDocuments(), 1);
    assert.equal(await stock(), 1);
});
test('old partial receipt stays in its original month and zero prices are flagged, then filled once', async () => {
    const po = await order('P1', { status: 'partially_received', receivedAt: new Date('2026-01-20'),
        items: [{ ...line, quantityReceived: 20, quantityInventoried: 20 }] });
    await new Inventory({ materialId: mat, plantId: ps, currentStock: 20 }).save();
    await receive(po, 80, '2026-02-10');
    assert.equal((await report(jan)).legacyReceiptCount, 1);
    assert.equal((await report(jan)).totalPurchaseCost, 22000);
    assert.equal((await report(feb)).totalPurchaseCost, 88000);
    const issue = await Distribution.create({ distributionCode: 'ZERO', fromPlantId: main, toPlantId: ps,
        status: 'confirmed', distributedAt: new Date('2026-02-15'), items: [{materialId: mat, quantity: 3, unitPrice: 0}] });
    assert.equal((await report(feb)).missingDistributionPrices, 1);
    const price = (unitPrice: number) => call(updateDistributionRecord, {items: [{ index: 0, unitPrice }]}, issue._id, {}, main);
    await price(500);
    await assert.rejects(price(600), /đã chốt/);
    assert.equal((await report(feb)).totalDistributionCost, 1500);
    assert.equal((await report(feb)).missingDistributionPrices, 0);
    assert.equal(await stock(), 100);
});

test('ignored receipts stay outside inventory, including after a partial credit and attempted relink', async () => {
    const po = await order('IGN', { items: [{ ...line, catalogStatus: 'ignored', inventorySkipReason: 'manual' }] });
    await receive(po, 100, '2026-01-08');
    await giveBack(po, 30, '2026-01-15');
    assert.equal((await report(jan)).totalNetPurchaseCost, 77000);
    await assert.rejects(call(linkPurchaseOrderItemMaterial, { materialId: String(mat) }, po._id), /phiếu trả NCC/);
    assert.equal(await stock(), undefined);
    assert.equal(await StockTransaction.countDocuments(), 0);
});

test('zero receipt is not an order-sized receipt and direct dispatch cannot be stocked twice', async () => {
    const at = new Date('2026-01-09');
    const po = await order('ZERO', { status: 'received', receivedAt: at, items: [
        { ...line, quantityReceived: 50, inventoryStatus: 'skipped', inventorySkipReason: 'express_dispatch' },
        { ...line, quantityReceived: 0 },
    ] });
    assert.equal((await report(jan)).totalPurchaseCost, 55000);
    await assert.rejects(call(linkPurchaseOrderItemMaterial, { materialId: String(mat) }, po._id), /xuất thẳng/);
    assert.equal(await stock(), undefined);
});

test('a stale edit cannot overwrite a receipt or change the resulting stock', async () => {
    const po = await order('STALE');
    const stale = new Date(po.updatedAt.getTime() - 1000);
    await receive(po, 60, '2026-01-14');
    assert.equal(await purchaseOrderRepository.updateById(String(po._id), { items: [] }, undefined, stale), null);
    assert.equal(await stock(), 60);
    assert.equal((await report(jan)).totalPurchaseCost, 66000);
});

test('return-only month reconciles across supplier, workbook, facility report and assistant ranking', async () => {
    const { start, end, prevStart } = periodRange('month');
    const po = await order('CREDIT');
    await receive(po, 100, prevStart.toISOString());
    await giveBack(po, 12, start.toISOString());
    const period = { startDate: start.toISOString(), endDate: end.toISOString() };
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await report(period, reports.exportMaterialReportExcel));
    assert.equal(book.getWorksheet('Tong quan vat tu')?.getCell('B6').value, -13200);
    assert.equal((await report(period, reports.getMaterialReportBySupplier))[0].totalAmount, -13200);
    assert.equal((await report(period, reports.getMaterialPriceComparisonReport))[0].receivedAt, undefined);
    const facility = await buildFacilityCostReport({ groupBy: 'month', startDate: start, endDate: end });
    assert.equal(facility.summary.materialSelfPurchaseCost, -13200);
    assert.equal((await computeCostByPlant('purchase_cost', 'month')).total, -13200);
    assert.equal((await computeCostByPlant('total_cost', 'month')).total, -13200);
});

test('purchase in boxes, receive, issue pieces and credit boxes without multiplying VAT or changing historical sizes', async () => {
    const pack = { unit: 'Hộp', size: 10 };
    const saved = await call(reports.updateMaterial, { purchasePack: pack, issuePolicy: 'replacement' }, mat);
    assert.equal(saved.issuePolicy, 'replacement');
    assert.equal(saved.reuseTrackingMode, 'none');
    const request = await PurchaseRequest.create({
        requestCode: 'DX-1', requestedBy: user, plantId: ps, status: 'approved',
        items: [{ ...line, unit: 'Hộp', quantityRequested: 3, quantityOrdered: 3, unitPrice: 25000, vatRate: 0.1 }],
    });
    const draft = await call(createPurchaseOrder, { purchaseRequestIds: [String(request._id)] });
    assert.equal(draft.items[0].unitsPerPurchase, 10);
    assert.equal(draft.items[0].unit, 'Hộp');
    assert.equal(draft.items[0].stockUnit, 'cái');
    assert.equal(draft.totalWithVat, 82500);
    await call(confirmPurchaseOrder, {}, draft.id);
    const po = { _id: draft.id };
    await receive(po, 1, '2026-01-10');
    await call(reports.updateMaterial, { purchasePack: { unit: 'Hộp', size: 20 } }, mat);
    await receive(po, 2, '2026-02-10');
    assert.equal(await stock(), 30);
    await giveBack(po, 1, '2026-02-11');
    assert.equal(await stock(), 20);
    const issue = (quantity: number, unit: string) => call(createInternalDistributionRecord, {
        requesterName: 'Tổ trưởng', items: [{ materialId: mat, quantity, unit, unitPrice: 2500, vatRate: 10 }],
    });
    await assert.rejects(issue(1, 'Hộp'), /đơn vị tồn/);
    await assert.rejects(issue(0.3, 'cái'), /số nguyên/);
    const issued = await issue(7, 'cái');
    assert.equal(issued.items[0].issuePolicy, 'replacement');
    assert.equal(issued.totalWithVat, 19250);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await report(feb, reports.exportMaterialReportExcel));
    const details = book.getWorksheet('Nhận và trả NCC')!;
    assert.equal(details.getCell('H2').value, 25000);
    assert.equal(details.getCell('P2').value, 20);
    assert.equal(details.getCell('P3').value, -10);
    const entries = await reports.getPurchaseCostEntriesByPlant({});
    assert.ok(entries.every((entry) => entry.unit === 'cái'));
    assert.equal(entries.reduce((sum, entry) => sum + entry.quantity, 0), 20);
    assert.equal(await stock(), 13);
    assert.equal((await report(jan)).totalPurchaseCost, 27500);
    assert.equal((await report(feb)).totalNetPurchaseCost, 27500);
    const dashboard = await report({ month: '2026-02' }, executiveReport);
    assert.equal(dashboard.summary.current.net, 27500);
    assert.equal(dashboard.entries.find((e:any) => !e.previous && e.kind === 'received').stockQuantity, 20);
    assert.equal(dashboard.entries.find((e:any) => e.kind === 'refund').stockQuantity, 10);
    await assert.rejects(call(reports.updateMaterial, { unit: 'gói' }, mat), /đã có tồn/);
    await assert.rejects(giveBack(po, 2, '2026-02-15'), /khong du/);
    assert.equal(await stock(), 13);
});

test('pack rules and per-code recovery are independent of accounting classification', async () => {
    await assert.rejects(call(reports.updateMaterial, { purchasePack: { unit: 'CÁI', size: 10 } }, mat), /Đơn vị mua/);
    await assert.rejects(call(reports.updateMaterial, { purchasePack: { unit: 'hộp', size: 0 } }, mat), /Đơn vị mua/);
    const m = await call(reports.updateMaterial, { issuePolicy: 'recoverable' }, mat);
    assert.equal(m.reuseTrackingMode, 'quantity');
    assert.equal(m.issuePolicy, 'recoverable');
    assert.equal(m.costType, undefined);
    assert.equal((await report({ issuePolicy: 'recoverable' }, reports.getAllMaterials)).total, 1);
    assert.equal((await report({ issuePolicy: 'replacement' }, reports.getAllMaterials)).total, 0);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await report({ issuePolicy: 'recoverable' }, reports.exportMaterialCatalogExcel));
    assert.equal(workbook.worksheets[0].getCell('H2').value, 'Thu hồi theo mã hàng');
    const old = purchaseUnits({ unit: 'cái', purchasePack: { unit: 'hộp', size: 10 } }, { unit: 'cái' });
    assert.equal(old.unitsPerPurchase, 1);
    const packed = { unit: 'cái', purchasePack: { unit: 'hộp', size: 10 } };
    assert.throws(() => purchaseUnits(packed, {}), /Thiếu đơn vị mua/);
    assert.throws(() => purchaseUnits(packed, { unit: 'hộp', quantityInventoried: 1 }), /đối chiếu/);
    assert.throws(() => purchaseUnits({ unit: 'cái' }, { unit: 'hộp' }), /Chưa có quy đổi/);
});

test('compensating and relinking a box order uses the original pack once', async () => {
    await call(reports.updateMaterial, { purchasePack: { unit: 'hộp', size: 10 } }, mat);
    const original = await order('BOX', { items: [{ ...line, quantityOrdered: 2, unit: 'hộp' }] });
    await receive(original, 1, '2026-01-10');
    const missing = await Shortage.findOne({ originalPurchaseOrderId: original._id });
    const delivery = await order('EXTRA');
    await receive(delivery, 1, '2026-02-12', {
        shortageAllocations: [{ shortageId: missing!._id, quantityReceived: 1 }],
    });
    assert.equal(await stock(), 21);
    await call(linkPurchaseOrderItemMaterial, { materialId: String(mat) }, original._id);
    assert.equal(await stock(), 21);
    assert.equal((await report(feb)).totalPurchaseCost, 2200);
});

const quickLine = { materialId: String(mat), quantity: 3, unit: 'cái', unitPrice: 2500, vatRate: 10, issuePolicy: 'consumable' };
const quick = (items: unknown[], extra = {}) => quickIssueSchema.parse({
    requestId: randomUUID(), targetLine: 'CM1', holderName: 'Lan', items, ...extra,
});

test('quick issue: only local stock and teams; mixed basket issues once and tracks only reusable items', async () => {
    const foot = await Material.create({ code: 'CV', name: 'Chân vịt', unit: 'cái', reuseTrackingMode: 'quantity' });
    const hidden = await Material.create({ code: 'X', name: 'Khác', unit: 'cái', trackInventory: false });
    await Inventory.collection.insertMany([
        { plantId: ps, materialId: mat, currentStock: 15 },
        { plantId: ps, materialId: foot._id, currentStock: 4 },
        { plantId: ps, materialId: hidden._id, currentStock: 8 },
        { plantId: main, materialId: mat, currentStock: 100 },
    ]);
    const campaign = await Campaign.create({ plantId: ps, itemCode: '416', campaignCode: 'TEST-416' });
    const body = quick([quickLine, {
        ...quickLine, materialId: String(foot._id), quantity: 1, issuePolicy: 'recoverable', unitPrice: 0,
    }], { usageCampaignId: String(campaign._id), fromPlantId: String(main), status: 'draft' });
    const receipt = await call(createInternalDistributionRecord, body);
    assert.equal(receipt.status, 'confirmed');
    assert.equal(receipt.usageItemCode, '416');
    assert.equal(receipt.totalWithVat, 8250);
    assert.equal(receipt.items[0].custodyAssignmentId, undefined);
    assert.ok(receipt.items[1].custodyAssignmentId);
    assert.equal(await Assignment.countDocuments({ holderName: 'Lan', lineName: 'CM1', itemCode: '416' }), 1);
    await assert.rejects(call(createInternalDistributionRecord, body), /đã được ghi nhận/);
    assert.equal(await stock(), 12);
    assert.equal(await stock(main), 100);
    const options = await call(getQuickIssueOptions, {}, undefined, { plantId: main });
    assert.equal(options.materials.length, 2);
    assert.equal(options.materials.find((m: any) => m.code === 'M1').lastPrice.unitPrice, 2500);
    assert.deepEqual(options.teams, [{ holderName: 'Lan', targetLine: 'CM1' }]);
    const elsewhere = await call(getQuickIssueOptions, {}, undefined, {}, main);
    assert.equal(elsewhere.materials.length, 1);
    assert.equal(elsewhere.materials[0].lastPrice, undefined);
    assert.deepEqual(elsewhere.teams, []);
    const search = await report({ search: '416' }, getAllDistributionRecords);
    assert.equal(search.data[0].id, receipt.id);
    const priced = await call(updateDistributionRecord, { items: [{ index: 1, unitPrice: 30000, vatRate: 8 }] }, receipt.id);
    assert.equal(priced.totalWithVat, 40650);
    assert.equal((await Assignment.findById(receipt.items[1].custodyAssignmentId))?.unitPrice, 30000);
    assert.equal(await stock(), 12);
    assert.equal(await StockTransaction.countDocuments(), 2);
});

test('price completion rolls back when a reusable item has already left its holder', async () => {
    await Material.updateOne({ _id: mat }, { reuseTrackingMode: 'quantity' });
    await Inventory.collection.insertOne({ plantId: ps, materialId: mat, currentStock: 5 });
    const campaign = await Campaign.create({ plantId: ps, itemCode: '416', campaignCode: 'RETURN' });
    const body = quick([{ ...quickLine, unitPrice: 0, issuePolicy: 'recoverable' }], { usageCampaignId: String(campaign._id) });
    const record = await call(createInternalDistributionRecord, body);
    await Assignment.updateOne({ _id: record.items[0].custodyAssignmentId }, { quantityReturnedUsable: 1 });
    await assert.rejects(call(updateDistributionRecord, { items: [{ index: 0, unitPrice: 30000 }] }, record.id), /đối chiếu/);
    assert.equal((await Distribution.findById(record.id))?.totalWithVat, 0);
    assert.equal(await stock(), 2);
});

test('quick issue: invalid or changed items and unavailable campaigns cannot post a partial basket', async () => {
    const foot = await Material.create({ code: 'CV', name: 'Chân vịt', unit: 'cái', reuseTrackingMode: 'quantity' });
    await Inventory.collection.insertMany([
        { plantId: ps, materialId: mat, currentStock: 15 },
        { plantId: ps, materialId: foot._id, currentStock: 3 },
    ]);
    const campaign = await Campaign.create({ plantId: ps, itemCode: '416', campaignCode: 'END', status: 'closed' });
    const item = { ...quickLine, materialId: String(foot._id), issuePolicy: 'recoverable' };
    const issue = (body: unknown) => call(createInternalDistributionRecord, body);
    assert.throws(() => quick([quickLine, quickLine]));
    assert.throws(() => quick([quickLine], { targetLine: '  ' }));
    await assert.rejects(issue(quick([{ ...quickLine, issuePolicy: 'replacement' }])), /đã thay đổi/);
    await assert.rejects(issue(quick([quickLine, item])), /đợt mã hàng/);
    await assert.rejects(issue(quick([quickLine, item], { usageCampaignId: String(campaign._id) })), /da dong/);
    await assert.rejects(issue(quick([quickLine, { ...item, quantity: 4 }], { usageCampaignId: String(campaign._id) })), /khong du/);
    assert.equal(await stock(), 15);
    assert.equal(await StockTransaction.countDocuments(), 0);
    assert.equal(await Distribution.countDocuments(), 0);
    assert.equal(await Assignment.countDocuments(), 0);
});
