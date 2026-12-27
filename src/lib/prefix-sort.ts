import type {
    AlexaListItem,
    MarketConfig,
    ProductConfig,
    RouteConfig,
} from './model';
import { formatMarketHeader, isMarketHeader, marketNameFromHeader, optimizeMarketAssignments } from './market-plan';
import { overridesForList, type ManualItemOverride } from './manual-order';
import { normalize } from './parser';

const SORT_PREFIX = /^(\d{2})>\s+(.+)$/s;
const LEGACY_SORT_PREFIX = /^\[(\d{2})\]\s+(.+)$/s;

export interface SortPrefix {
    number: number;
    originalText: string;
}

export interface PrefixTarget {
    key: string;
    id?: string;
    version?: number;
    originalText: string;
    market: string;
    category: string;
    product: string;
    currentValue?: string;
    currentPrefix?: number;
}

export interface PrefixUpdate {
    id: string;
    version: number;
    from: string;
    to: string;
}

export interface PrefixDelete {
    id: string;
    version: number;
    value: string;
}

export interface PrefixCreate {
    key: string;
    value: string;
    originalText: string;
}

export interface PrefixSortPlan {
    desired: PrefixTarget[];
    updates: PrefixUpdate[];
    deletes: PrefixDelete[];
    creates: PrefixCreate[];
    fallback: boolean;
    rebuildFrom: number | null;
}

export function parseSortPrefix(text: string): SortPrefix | undefined {
    const value = String(text || '').trim();
    const match = value.match(SORT_PREFIX) || value.match(LEGACY_SORT_PREFIX);
    if (!match) return undefined;
    const number = Number(match[1]);
    const originalText = String(match[2] || '').trim();
    if (!Number.isInteger(number) || number < 0 || number > 99 || !originalText) return undefined;
    return { number, originalText };
}

export function stripSortPrefix(text: string): string {
    let value = String(text || '').trim();
    for (let depth = 0; depth < 16; depth++) {
        const parsed = parseSortPrefix(value);
        if (!parsed) break;
        value = parsed.originalText;
    }
    return value;
}

export function formatSortPrefix(number: number, originalText: string): string {
    if (!Number.isInteger(number) || number < 0 || number > 99) {
        throw new Error(`Ungültiger ShoppingRoute-Sortierpräfix: ${number}`);
    }
    const text = stripSortPrefix(originalText);
    if (!text) throw new Error('Ein Sortierpräfix benötigt einen sichtbaren Originaltext.');
    return `${String(number).padStart(2, '0')}> ${text}`;
}

function marketOrder(markets: MarketConfig[], marketName: string): number {
    const market = markets.find(entry => normalize(entry.name) === normalize(marketName));
    return Number.isFinite(Number(market?.order)) ? Number(market?.order) : 9999;
}

function categoryOrder(routes: RouteConfig[], marketName: string, category: string): number {
    const marketRoutes = routes.filter(entry => normalize(entry.market) === normalize(marketName));
    const index = marketRoutes.findIndex(entry => normalize(entry.category) === normalize(category));
    if (index >= 0) return (index + 1) * 10;
    const route = routes.find(entry =>
        normalize(entry.market) === normalize(marketName) && normalize(entry.category) === normalize(category),
    );
    return Number.isFinite(Number(route?.order)) ? Number(route?.order) : 9999;
}

function active(items: AlexaListItem[]): AlexaListItem[] {
    return items.filter(item => item && item.completed === false && item.id && stripSortPrefix(item.value));
}

function usableVersion(item: AlexaListItem): number | undefined {
    const version = Number(item.version);
    return Number.isInteger(version) && version > 0 ? version : undefined;
}

/**
 * Build the one logical route order. Product and market recognition always sees prefix-free text.
 *
 * @param items Current direct Amazon list snapshot.
 * @param markets Configured active markets.
 * @param routes Configured walking routes.
 * @param products Configured product catalogue.
 * @param fallbackMarket Market used when no assignment matches.
 * @param priorityMarket Current market priority.
 * @param minimumItemsPerMarket Consolidation threshold.
 * @param marketHeaders Whether market headers belong in the route.
 * @param manualOverrides Current per-item manual Admin overrides.
 * @param listName Managed list name used to scope overrides.
 */
export function buildPrefixTargets(
    items: AlexaListItem[],
    markets: MarketConfig[],
    routes: RouteConfig[],
    products: ProductConfig[],
    fallbackMarket: string,
    priorityMarket = '',
    minimumItemsPerMarket = 1,
    marketHeaders = false,
    manualOverrides: ManualItemOverride[] = [],
    listName = '',
): PrefixTarget[] {
    const current = active(items);
    const headersByMarket = new Map<string, AlexaListItem[]>();
    const real: AlexaListItem[] = [];
    for (const item of current) {
        const text = stripSortPrefix(item.value);
        const headerMarket = marketNameFromHeader(text, markets);
        if (headerMarket) {
            const market = markets.find(entry => entry.enabled !== false && normalize(entry.name) === normalize(headerMarket));
            if (market) {
                const entries = headersByMarket.get(normalize(market.name)) || [];
                entries.push(item);
                headersByMarket.set(normalize(market.name), entries);
            }
            continue;
        }
        if (isMarketHeader(text, markets)) continue;
        real.push({ ...item, value: text });
    }

    const manualById = new Map(overridesForList(manualOverrides, listName).map(entry => [entry.itemId, entry]));
    const automaticallyAssigned = optimizeMarketAssignments(
        real,
        markets,
        products,
        fallbackMarket,
        priorityMarket,
        minimumItemsPerMarket,
    ).map(entry => {
        const manual = manualById.get(String(entry.source.id));
        const parsed = manual?.market ? { ...entry.parsed, market: manual.market } : entry.parsed;
        return {
            ...entry,
            parsed,
            manualPosition: manual?.position,
            marketOrder: marketOrder(markets, parsed.market),
            categoryOrder: categoryOrder(routes, parsed.market, parsed.category),
        };
    }).sort((left, right) => {
        if (left.marketOrder !== right.marketOrder) return left.marketOrder - right.marketOrder;
        if (left.categoryOrder !== right.categoryOrder) return left.categoryOrder - right.categoryOrder;
        const category = left.parsed.category.localeCompare(right.parsed.category, 'de', { sensitivity: 'base' });
        if (category !== 0 && left.categoryOrder === 9999 && right.categoryOrder === 9999) return category;
        const product = left.parsed.productName.localeCompare(right.parsed.productName, 'de', { sensitivity: 'base' });
        if (product !== 0) return product;
        return String(left.source.id).localeCompare(String(right.source.id));
    });

    const marketKeys: string[] = [];
    const grouped = new Map<string, typeof automaticallyAssigned>();
    for (const entry of automaticallyAssigned) {
        const key = normalize(entry.parsed.market);
        if (!grouped.has(key)) marketKeys.push(key);
        const group = grouped.get(key) || [];
        group.push(entry);
        grouped.set(key, group);
    }
    const assigned = marketKeys.flatMap(key => {
        const group = grouped.get(key) || [];
        const manual = group
            .filter(entry => Number.isInteger(entry.manualPosition))
            .sort((a, b) => Number(a.manualPosition) - Number(b.manualPosition) || String(a.source.id).localeCompare(String(b.source.id)));
        const ordered = group.filter(entry => !Number.isInteger(entry.manualPosition));
        for (const entry of manual) {
            const position = Math.max(0, Math.min(ordered.length, Number(entry.manualPosition)));
            ordered.splice(position, 0, entry);
        }
        return ordered;
    });

    const targets: PrefixTarget[] = [];
    let lastMarket = '';
    for (const entry of assigned) {
        const market = entry.parsed.market;
        if (
            marketHeaders &&
            normalize(market) !== normalize(fallbackMarket) &&
            normalize(market) !== normalize(lastMarket)
        ) {
            const existing = headersByMarket.get(normalize(market))?.shift();
            const text = formatMarketHeader(market);
            targets.push({
                key: existing ? `id:${existing.id}` : `header:${normalize(market)}`,
                id: existing?.id,
                version: existing ? usableVersion(existing) : undefined,
                originalText: text,
                market,
                category: '',
                product: text,
                currentValue: existing ? String(existing.value).trim() : undefined,
                currentPrefix: existing ? parseSortPrefix(existing.value)?.number : undefined,
            });
        }
        const originalText = stripSortPrefix(entry.parsed.originalText);
        targets.push({
            key: `id:${entry.source.id}`,
            id: String(entry.source.id),
            version: usableVersion(entry.source),
            originalText,
            market,
            category: entry.parsed.category,
            product: entry.parsed.productName,
            currentValue: String(items.find(item => String(item.id) === String(entry.source.id))?.value || '').trim(),
            currentPrefix: parseSortPrefix(items.find(item => String(item.id) === String(entry.source.id))?.value || '')?.number,
        });
        lastMarket = market;
    }
    if (targets.length > 99) throw new Error(`Die Liste enthält ${targets.length} Soll-Einträge; maximal 99 sind zulässig.`);
    return targets;
}

function distribute(lowerExclusive: number, upperExclusive: number, count: number): number[] | undefined {
    const available = upperExclusive - lowerExclusive - 1;
    if (count < 1) return [];
    if (available < count) return undefined;
    const numbers: number[] = [];
    for (let index = 1; index <= count; index++) {
        const number = Math.floor(lowerExclusive + (index * (upperExclusive - lowerExclusive)) / (count + 1));
        if (number <= lowerExclusive || number >= upperExclusive || numbers.includes(number)) return undefined;
        numbers.push(number);
    }
    return numbers;
}

function staleActiveItems(items: AlexaListItem[], desiredIds: Set<string>): AlexaListItem[] {
    return active(items).filter(item => !desiredIds.has(String(item.id)));
}

function requireWritableItem(item: Pick<PrefixTarget, 'id' | 'version'>, action: string): asserts item is { id: string; version: number } {
    if (!item.id || !item.version) throw new Error(`${action}: Item-ID oder positive Amazon-Version fehlt.`);
}

function buildFallback(
    items: AlexaListItem[],
    desired: PrefixTarget[],
    problemIndex: number,
): PrefixSortPlan {
    let rebuildFrom = Math.max(0, problemIndex);
    // A missing target or a target whose visible position is not already exact ends the reusable prefix.
    for (let index = 0; index < rebuildFrom; index++) {
        const target = desired[index];
        if (!target.id || target.currentPrefix === undefined || target.currentValue !== formatSortPrefix(target.currentPrefix, target.originalText)) {
            rebuildFrom = index;
            break;
        }
        if (index > 0 && target.currentPrefix <= (desired[index - 1].currentPrefix || 0)) {
            rebuildFrom = index;
            break;
        }
    }
    let lower = rebuildFrom > 0 ? desired[rebuildFrom - 1].currentPrefix ?? -1 : -1;
    let numbers = distribute(lower, 100, desired.length - rebuildFrom);
    // A high preserved prefix (for example 99) may leave too little suffix space. Move the rebuild point upward only
    // as far as necessary so the remaining targets can be spread over 00>–99> without renumbering a larger prefix.
    while (!numbers && rebuildFrom > 0) {
        rebuildFrom -= 1;
        lower = rebuildFrom > 0 ? desired[rebuildFrom - 1].currentPrefix ?? -1 : -1;
        numbers = distribute(lower, 100, desired.length - rebuildFrom);
    }
    if (!numbers) throw new Error('Der neu aufzubauende Listenteil passt nicht in die Präfixe 00>–99>.');

    const deleteById = new Map<string, PrefixDelete>();
    for (const item of staleActiveItems(items, new Set(desired.slice(0, rebuildFrom).flatMap(target => target.id ? [target.id] : [])))) {
        const version = usableVersion(item);
        if (!version) throw new Error(`DELETE für ID ${item.id}: positive Amazon-Version fehlt.`);
        deleteById.set(String(item.id), { id: String(item.id), version, value: String(item.value).trim() });
    }
    const creates = desired.slice(rebuildFrom).map((target, index) => ({
        key: target.key,
        originalText: target.originalText,
        value: formatSortPrefix(numbers[index], target.originalText),
    }));
    return {
        desired,
        updates: [],
        deletes: [...deleteById.values()],
        creates,
        fallback: true,
        rebuildFrom,
    };
}

/**
 * Preserve every already valid ordered prefix. Number all gaps evenly. The first gap that cannot hold its targets
 * switches to a deterministic suffix rebuild; no prefix above that point is touched.
 *
 * @param items Current direct Amazon list snapshot.
 * @param desired Fully ordered prefix-free route targets.
 */
export function createPrefixSortPlan(items: AlexaListItem[], desired: PrefixTarget[]): PrefixSortPlan {
    if (desired.length > 99) throw new Error('Maximal 99 aktive Listeneinträge sind zulässig.');
    const fixed: Array<{ index: number; number: number }> = [];
    for (let index = 0; index < desired.length; index++) {
        const target = desired[index];
        if (target.id && target.currentPrefix !== undefined) fixed.push({ index, number: target.currentPrefix });
    }

    let previousIndex = -1;
    let previousNumber = -1;
    const assigned = new Map<number, number>();
    const boundaries = [...fixed, { index: desired.length, number: 100 }];
    for (const boundary of boundaries) {
        if (boundary.number <= previousNumber || boundary.index <= previousIndex) {
            return buildFallback(items, desired, Math.max(0, boundary.index));
        }
        const gapCount = boundary.index - previousIndex - 1;
        const numbers = distribute(previousNumber, boundary.number, gapCount);
        if (!numbers) return buildFallback(items, desired, previousIndex + 1);
        numbers.forEach((number, offset) => assigned.set(previousIndex + 1 + offset, number));
        if (boundary.index < desired.length) assigned.set(boundary.index, boundary.number);
        previousIndex = boundary.index;
        previousNumber = boundary.number;
    }

    const updates: PrefixUpdate[] = [];
    const creates: PrefixCreate[] = [];
    for (let index = 0; index < desired.length; index++) {
        const target = desired[index];
        const to = formatSortPrefix(assigned.get(index)!, target.originalText);
        if (!target.id) {
            creates.push({ key: target.key, value: to, originalText: target.originalText });
            continue;
        }
        if (target.currentValue === to) continue;
        requireWritableItem(target, `UPDATE für ID ${target.id}`);
        updates.push({ id: target.id, version: target.version, from: target.currentValue || '', to });
    }

    const desiredIds = new Set(desired.flatMap(target => target.id ? [target.id] : []));
    const deletes = staleActiveItems(items, desiredIds).map(item => {
        const version = usableVersion(item);
        if (!version) throw new Error(`DELETE für ID ${item.id}: positive Amazon-Version fehlt.`);
        return { id: String(item.id), version, value: String(item.value).trim() };
    });
    return { desired, updates, deletes, creates, fallback: false, rebuildFrom: null };
}

export function expectedValues(plan: PrefixSortPlan): string[] {
    if (plan.fallback) {
        const kept = plan.desired.slice(0, plan.rebuildFrom || 0).map(target => String(target.currentValue));
        return kept.concat(plan.creates.map(create => create.value));
    }
    const updated = new Map(plan.updates.map(update => [update.id, update.to]));
    const created = new Map(plan.creates.map(create => [create.key, create.value]));
    return plan.desired.map(target => target.id ? (updated.get(target.id) || String(target.currentValue)) : created.get(target.key)!).filter(Boolean);
}

export interface PrefixVerification {
    ok: boolean;
    reason?: string;
}

export function verifyPrefixResult(
    items: AlexaListItem[],
    plan: PrefixSortPlan,
    allowAdditionalExternalItems = false,
): PrefixVerification {
    const current = active(items);
    const byId = new Map(current.map(item => [String(item.id), String(item.value).trim()]));
    for (const deletion of plan.deletes) {
        if (byId.has(deletion.id)) return { ok: false, reason: `Gelöschte ID ${deletion.id} ist weiterhin aktiv.` };
    }
    const updated = new Map(plan.updates.map(update => [update.id, update.to]));
    const keptTargets = plan.fallback ? plan.desired.slice(0, plan.rebuildFrom || 0) : plan.desired;
    const plannedIds = new Set(plan.desired.flatMap(target => target.id ? [target.id] : []));
    for (const target of keptTargets) {
        if (!target.id) continue;
        const wanted = updated.get(target.id) || target.currentValue;
        if (wanted && byId.get(target.id) === wanted) continue;

        // Amazon can replace an item ID after a successful write. Only accept an unambiguous
        // replacement with the exact target value; never accept an unchanged ID with a wrong value.
        if (wanted && !byId.has(target.id)) {
            const matchingTargets = keptTargets.filter(entry =>
                (updated.get(entry.id || '') || entry.currentValue) === wanted,
            );
            const replacements = current.filter(item =>
                !plannedIds.has(String(item.id)) && String(item.value).trim() === wanted,
            );
            const createdWithSameValue = plan.creates.some(create => create.value === wanted);
            if (matchingTargets.length === 1 && replacements.length === 1 && !createdWithSameValue) continue;
        }
        return { ok: false, reason: `ID ${target.id} besitzt nicht den erwarteten Zielwert „${wanted || ''}“.` };
    }
    if (allowAdditionalExternalItems) {
        const actualCounts = new Map<string, number>();
        for (const item of current) {
            const value = String(item.value).trim();
            actualCounts.set(value, (actualCounts.get(value) || 0) + 1);
        }
        const createdCounts = new Map<string, number>();
        for (const create of plan.creates) createdCounts.set(create.value, (createdCounts.get(create.value) || 0) + 1);
        for (const [value, count] of createdCounts) {
            if ((actualCounts.get(value) || 0) < count) {
                return { ok: false, reason: `Batch-CREATE-Ziel „${value}“ ist nicht vollständig vorhanden.` };
            }
        }
        return { ok: true };
    }
    const actual = current.map(item => String(item.value).trim()).sort((a, b) => a.localeCompare(b, 'de', { numeric: true }));
    const expected = expectedValues(plan);
    if (actual.length !== expected.length) return { ok: false, reason: `Erwartet ${expected.length}, gefunden ${actual.length} aktive Items.` };
    for (let index = 0; index < expected.length; index++) {
        if (actual[index] !== expected[index]) {
            return { ok: false, reason: `Position ${index + 1}: erwartet „${expected[index]}“, gefunden „${actual[index]}“.` };
        }
    }
    const expectedOriginals = expected.map(stripSortPrefix).sort();
    const actualOriginals = actual.map(stripSortPrefix).sort();
    if (JSON.stringify(expectedOriginals) !== JSON.stringify(actualOriginals)) {
        return { ok: false, reason: 'Die sichtbaren Originaltexte stimmen nach dem Apply nicht überein.' };
    }
    return { ok: true };
}
