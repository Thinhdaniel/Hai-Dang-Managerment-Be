import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAssetSearchConditions, tokenizeAssetSearch } from '@/utils/assetSearch';

const matchesAsset = (asset: Record<string, unknown>, search: string) =>
    buildAssetSearchConditions(search).every((condition) =>
        condition.$or.some((fieldCondition) =>
            Object.entries(fieldCondition).some(([field, regex]) => regex.test(String(asset[field] ?? '')))
        )
    );

test('chuẩn hóa dấu ngoặc nhưng giữ nguyên token mã máy', () => {
    assert.deepEqual(tokenizeAssetSearch('  2 kim (móc xích)  '), ['2', 'kim', 'móc', 'xích']);
    assert.deepEqual(tokenizeAssetSearch('2KMX-JUKI-HD-006'), ['2KMX-JUKI-HD-006']);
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
