import { buildSearchRegex, escapeRegExp, normalizeSearchTerm } from '@/utils/search';

export const ASSET_SEARCH_FIELDS = ['name', 'machineCode', 'serial', 'type', 'model'] as const;

type AssetSearchField = (typeof ASSET_SEARCH_FIELDS)[number] | 'legacyTagNumber';

export type AssetSearchCondition = {
    $or: Array<Partial<Record<AssetSearchField, RegExp>>>;
};

const EDGE_PUNCTUATION = /^[()[\]{}.,;:!?"'“”‘’]+|[()[\]{}.,;:!?"'“”‘’]+$/g;

export const tokenizeAssetSearch = (value: unknown) => {
    const normalized = normalizeSearchTerm(value);
    if (!normalized) return [];

    return [
        ...new Set(
            normalized
                .split(/\s+/)
                .map((token) => token.replace(EDGE_PUNCTUATION, '').trim())
                .filter(Boolean)
        ),
    ];
};

/**
 * UI danh sách và trợ lý AI phải dùng cùng một ngữ nghĩa tìm kiếm:
 * mỗi token xuất hiện ở ít nhất một trường máy, các token kết hợp theo AND.
 */
export function getAssetTagSearch(value: unknown) {
    const raw = typeof value === 'string' ? value.trim() : '';
    const prefix = /^(?:(?:số|so)\s+)?(?:thẻ|the)(?:\s+treo)?(?:\s+(?:cũ|cu))?(?:\s*:\s*|\s+)(.+)$/iu.exec(raw);
    const tag = prefix ? prefix[1].trim() : raw;
    if (!tag || tag.length > 64 || (!prefix && (!/\d/.test(tag) || /\s/.test(tag)))) return undefined;
    return { exact: new RegExp(`^${escapeRegExp(tag)}$`, 'i'), explicit: Boolean(prefix) };
}

export const buildAssetSearchConditions = (value: unknown): AssetSearchCondition[] => {
    const tag = getAssetTagSearch(value);
    if (tag?.explicit) return [{ $or: [{ legacyTagNumber: tag.exact }] }];

    const tokens = tokenizeAssetSearch(value);
    return tokens.flatMap((token) => {
        const regex = buildSearchRegex(token);
        if (!regex) return [];

        const conditions: AssetSearchCondition['$or'] = ASSET_SEARCH_FIELDS.map((field) => ({ [field]: regex }));
        if (tag && tokens.length === 1) conditions.push({ legacyTagNumber: tag.exact });
        return [{ $or: conditions }];
    });
};
