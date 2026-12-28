import { buildSearchRegex, escapeRegExp, normalizeSearchTerm } from '@/utils/search';

export const ASSET_SEARCH_FIELDS = ['name', 'machineCode', 'serial', 'type', 'model'] as const;

type AssetSearchField = (typeof ASSET_SEARCH_FIELDS)[number] | 'legacyTagNumber';

export type AssetSearchCondition = {
    $or: Array<Partial<Record<AssetSearchField, RegExp>> | { name: { $not: RegExp }; type: RegExp }>;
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

export function getAssetTagSearch(value: unknown) {
    const raw = typeof value === 'string' ? value.trim() : '';
    const prefix = /^(?:(?:số|so)\s+)?(?:thẻ|the)(?:\s+treo)?(?:\s+(?:cũ|cu))?(?:\s*:\s*|\s+)(.+)$/iu.exec(raw);
    const tag = prefix ? prefix[1].trim() : raw;
    if (!tag || tag.length > 64 || (!prefix && (!/\d/.test(tag) || /\s/.test(tag)))) return undefined;
    return { exact: new RegExp(`^${escapeRegExp(tag)}$`, 'i'), explicit: Boolean(prefix) };
}

// Số kim là một thuộc tính, không phải chữ số có thể lấy từ serial, model hoặc mã máy.
const NEEDLE_PHRASE = /(?:^|\s)(?:m[áa]y\s+)?([1-9]\d*)[\s-]*k(?:im)?(?=\s|$)/gi;
const needlePattern = (count: string) =>
    new RegExp(String.raw`(?:^|[\s([/,;:_-])m?${count}[\s-]*k(?:im|mx|tn|cd)?(?=$|[\s)\]/,;:._-])`, 'i');
const ANY_NEEDLE_COUNT = needlePattern(String.raw`\d+`);

export const buildAssetSearchConditions = (value: unknown): AssetSearchCondition[] => {
    const tag = getAssetTagSearch(value);
    if (tag?.explicit) return [{ $or: [{ legacyTagNumber: tag.exact }] }];

    const result: AssetSearchCondition[] = [];
    const tokens = tokenizeAssetSearch(value);
    const remaining = tokens.join(' ').replace(NEEDLE_PHRASE, (_, count: string) => {
        const needle = needlePattern(count);
        // Tên đã ghi rõ số kim thì không để loại nhập tự do mâu thuẫn ghi đè.
        result.push({ $or: [{ name: needle }, { name: { $not: ANY_NEEDLE_COUNT }, type: needle }] });
        return ' ';
    });
    for (const token of remaining.split(' ')) {
        const regex = buildSearchRegex(token);
        if (!regex) continue;

        const conditions: AssetSearchCondition['$or'] = ASSET_SEARCH_FIELDS.map((field) => ({ [field]: regex }));
        if (tag && tokens.length === 1) conditions.push({ legacyTagNumber: tag.exact });
        result.push({ $or: conditions });
    }
    return result;
};
