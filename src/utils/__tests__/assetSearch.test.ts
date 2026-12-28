import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAssetSearchConditions, tokenizeAssetSearch } from '@/utils/assetSearch';

const matchesAsset = (asset: Record<string, unknown>, search: string) =>
    buildAssetSearchConditions(search).every((condition) =>
        condition.$or.some((fieldCondition) =>
            Object.entries(fieldCondition).every(([field, rule]) => {
                const value = String(asset[field] ?? '');
                return rule instanceof RegExp ? rule.test(value) : !rule.$not.test(value);
            })
        )
    );

test('chuẩn hóa dấu ngoặc nhưng giữ nguyên token mã máy', () => {
    assert.deepEqual(tokenizeAssetSearch('  2 kim (móc xích)  '), ['2', 'kim', 'móc', 'xích']);
    assert.deepEqual(tokenizeAssetSearch('2KMX-JUKI-HD-006'), ['2KMX-JUKI-HD-006']);
});

test('số kim không được ghép từ số thứ tự, serial, model hay một phần của số lớn hơn', () => {
    const wrong = [
        { name: 'Máy 1 kim', machineCode: '1K-JUKI-HD-002' },
        { name: 'Máy 1 kim', serial: 'HZ12009' },
        { name: 'Máy 1 kim', model: 'DDL-8700-2' },
        { name: 'Máy 1 kim số 2' },
        { name: 'Máy 12 kim' },
        { name: 'Máy 1 kim', type: 'Máy 2 kim' },
        { name: 'Máy 1K', type: 'Máy 2 kim' },
        { name: 'Máy may', model: '2 kim' },
    ];
    for (const search of ['Máy 2 kim', 'may 2 KIM', '2 kim', '2kim', 'Máy 2K']) {
        assert.deepEqual(
            wrong.filter((a) => matchesAsset(a, search)),
            [],
            search
        );
    }
    assert.equal(matchesAsset({ name: 'Máy 2 kim', serial: '121' }, 'Máy 1 kim'), false);
});

test('ưu tiên tên, dùng loại khi tên chung, nhận dạng cách viết tắt và khoảng trắng', () => {
    const right = [
        { name: 'Máy 2 kim (móc xích)', type: 'Máy 1 kim' },
        { name: 'Máy 2K móc xích' },
        { name: 'Máy 2kim' },
        { name: '2 kim' },
        { name: 'Máy may', type: 'Máy 2   kim' },
        { name: 'Máy may', type: 'M2K' },
    ];
    for (const search of ['Máy 2 kim', 'may 2 KIM', '  2   kim ', '2kim', 'Máy 2K']) {
        assert.deepEqual(
            right.filter((a) => matchesAsset(a, search)),
            right,
            search
        );
    }
});

test('vẫn tra độc lập theo số, mã đầy đủ, thẻ cũ hoặc kết hợp số kim với mã hãng', () => {
    const a = { name: 'Máy 1 kim', serial: '17205037', machineCode: '1K-JUKI-HD-002', legacyTagNumber: '2' };
    for (const q of ['205', '1K-JUKI-HD-002', 'thẻ 2', 'Máy 1 kim JUKI']) assert.equal(matchesAsset(a, q), true);
    assert.equal(matchesAsset(a, 'Máy 1 kim SIRUBA'), false);
    assert.equal(matchesAsset({ name: 'Máy 1 kim', machineCode: '2KMX-JUKI-HD-006' }, '2KMX-JUKI-HD-006'), true);
});

test('khớp tên có dấu ngoặc giống cách trợ lý AI lọc theo từng token', () => {
    assert.equal(
        matchesAsset(
            {
                name: 'Máy 2 kim (móc xích)',
                machineCode: '2K-SIRUBA-HD-008',
                serial: '170224002',
            },
            '2 kim móc xích'
        ),
        true
    );
});

test('cho phép các token khớp trên nhiều trường máy khác nhau', () => {
    assert.equal(
        matchesAsset(
            {
                name: 'Máy 2k móc xích',
                machineCode: '2K-JUKI-HD-001',
                type: 'Máy 2 kim',
            },
            '2 kim móc xích'
        ),
        true
    );
});

test('không trả máy thiếu một token bắt buộc', () => {
    assert.equal(
        matchesAsset(
            {
                name: 'Máy 2 kim thắt nút',
                machineCode: '2KTN-JUKI-HD-001',
                type: 'Máy 2 kim',
            },
            '2 kim móc xích'
        ),
        false
    );
});

test('tra số thẻ chính xác, giữ số 0 đầu và cho phép nhiều hồ sơ cùng thẻ', () => {
    const assets = [
        { legacyTagNumber: '227', plant: 'CS1' },
        { legacyTagNumber: '227', plant: 'Phú Sơn' },
        { legacyTagNumber: '1227' },
        { legacyTagNumber: '0227' },
        { serial: '227' },
    ];
    assert.deepEqual(
        assets.filter((asset) => matchesAsset(asset, 'thẻ 227')),
        assets.slice(0, 2)
    );
    assert.deepEqual(
        assets.filter((asset) => matchesAsset(asset, 'so the treo cu: 0227')),
        [assets[3]]
    );
    assert.deepEqual(
        assets.filter((asset) => matchesAsset(asset, '227')),
        [assets[0], assets[1], assets[4]]
    );
});

test('mã thẻ có ký tự đặc biệt được tìm theo nghĩa đen', () => {
    assert.equal(matchesAsset({ legacyTagNumber: 'A.227' }, 'thẻ A.227'), true);
    assert.equal(matchesAsset({ legacyTagNumber: 'AA227' }, 'thẻ A.227'), false);
});
