import { describe, expect, it } from 'vitest';
import { fenceText } from '../src/core/fence.ts';
import { DEFINITIONS, HDR10_PLUS, NO_DUTCH, fakeArr, fixture, stack, type Rec } from './helpers/qualityStack.ts';
import { jsonResponse } from './helpers/serve.ts';

/**
 * get_custom_formats, get_quality_profiles and get_quality_definitions against
 * fake instances (test/helpers/qualityStack.ts). Profiles come from a real
 * Radarr capture; formats and definitions are built from the API spec.
 */

type Page = { items: Record<string, unknown>[]; total: number; returned: number; degraded: string[] };
const read = async (call: ReturnType<typeof stack>['call'], name: string, args: Record<string, unknown> = {}) => {
    const out = await call(name, args);
    return { page: out.structuredContent as Page, text: out.content[0]?.text ?? '' };
};

const fence = (field: string, text: string, service = 'radarr') => fenceText(text, { service, field });

describe('get_custom_formats', () => {
    it('lists names and condition counts, and nothing that writes', async () => {
        const arr = fakeArr({ formats: [NO_DUTCH, HDR10_PLUS] });
        const { call } = stack({ radarr: arr });

        const { page, text } = await read(call, 'get_custom_formats', { service: 'radarr' });

        expect(page.total).toBe(2);
        expect(page.items.map(i => [i['id'], i['conditions']])).toEqual([[7, 1], [8, 2]]);
        expect(page.items[0]?.['name']).toBe(fence('format', 'HDR10+'));
        expect(page.items[0]?.['specifications']).toBeUndefined();
        expect(text).toContain('2 of 2 custom format(s)');
        expect(arr.calls.map(c => c.method)).toEqual(['GET']);
    });

    it('standard names the condition types, full gives every condition as TRaSH Guides publishes it', async () => {
        const { call } = stack({ radarr: fakeArr({ formats: [NO_DUTCH] }) });

        const standard = (await read(call, 'get_custom_formats', { detail: 'standard' })).page.items[0];
        const full = (await read(call, 'get_custom_formats', { detail: 'full' })).page.items[0];

        expect(standard?.['implementations']).toEqual({ LanguageSpecification: 1, ReleaseTitleSpecification: 1 });
        expect(full?.['includeCustomFormatWhenRenaming']).toBe(true);
        expect(full?.['specifications']).toEqual([
            { name: fence('condition', 'Dutch'), implementation: 'LanguageSpecification', negate: true, required: false, fields: { value: 7, exceptLanguage: false } },
            { name: fence('condition', 'Any x265'), implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: { value: fence('value', 'x265') } }
        ]);
    });

    it('filters by id, and by name ignoring case', async () => {
        const { call } = stack({ radarr: fakeArr({ formats: [NO_DUTCH, HDR10_PLUS] }) });

        expect((await read(call, 'get_custom_formats', { id: 8 })).page.items.map(i => i['id'])).toEqual([8]);
        expect((await read(call, 'get_custom_formats', { name: 'NOT dutch' })).page.items.map(i => i['id'])).toEqual([8]);
        expect((await read(call, 'get_custom_formats', { name: 'nothing like this' })).page.total).toBe(0);
    });

    it('reads Radarr and Sonarr together, and names an instance that is down instead of going quiet', async () => {
        const radarr = fakeArr({ formats: [HDR10_PLUS] });
        const sonarr = fakeArr({ formats: [NO_DUTCH] });
        sonarr.hooks.before = () => jsonResponse({ message: 'down' }, 500);
        const { call } = stack({ radarr, sonarr });

        const { page, text } = await read(call, 'get_custom_formats');

        expect(page.items.map(i => i['service'])).toEqual(['radarr']);
        expect(page.degraded).toEqual(['sonarr']);
        expect(text).toContain('sonarr');
    });
});

describe('get_quality_profiles', () => {
    const CAPTURE = fixture<Rec>('radarr', 'qualityprofile-detail.json');
    type Item = { format: number; name: string; score: number };
    // Three formats: one scored, one at zero, one negative.
    const PROFILE: Rec = {
        ...CAPTURE,
        formatItems: [
            { format: 93, name: 'Good', score: 1000 },
            { format: 73, name: 'Neutral', score: 0 },
            { format: 27, name: 'Bad', score: -5000 }
        ] satisfies Item[]
    };

    it('minimal gives the gates and the counts', async () => {
        const { call } = stack({ radarr: fakeArr({ profiles: [PROFILE] }) });

        const { page, text } = await read(call, 'get_quality_profiles', { detail: 'minimal' });

        expect(page.items[0]).toMatchObject({
            service: 'radarr',
            id: 16,
            minFormatScore: 200000,
            cutoffFormatScore: 1000000,
            minUpgradeFormatScore: 1,
            formats: { total: 3, scored: 2 }
        });
        expect(page.items[0]?.['cutoff']).toEqual({ id: 1001, name: fence('quality', '2160p Balanced') });
        expect(page.items[0]?.['scoredFormats']).toBeUndefined();
        expect(text).toContain('cutoff score 1000000');
    });

    it('standard adds the allowed qualities and the formats that score, best first', async () => {
        const { call } = stack({ radarr: fakeArr({ profiles: [PROFILE] }) });

        const [p] = (await read(call, 'get_quality_profiles')).page.items;

        expect((p?.['qualities'] as { id: number }[]).map(q => q.id)).toEqual([1001]);
        expect((p?.['scoredFormats'] as Item[]).map(f => [f.format, f.score])).toEqual([[93, 1000], [27, -5000]].sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0)));
    });

    it('full lists every quality, allowed or not, and every format with its score', async () => {
        const { call } = stack({ radarr: fakeArr({ profiles: [PROFILE] }) });

        const [p] = (await read(call, 'get_quality_profiles', { detail: 'full' })).page.items;

        expect((p?.['qualities'] as unknown[]).length).toBe(16);
        expect((p?.['formatItems'] as Item[]).map(f => f.format)).toEqual([93, 73, 27]);
    });

    it('filters by id and covers Sonarr in the same call', async () => {
        const sonarrProfiles = fixture<Rec[]>('sonarr', 'qualityprofile.json');
        const { call } = stack({ radarr: fakeArr({ profiles: [PROFILE] }), sonarr: fakeArr({ profiles: sonarrProfiles }) });

        expect((await read(call, 'get_quality_profiles', { service: 'radarr', id: 16 })).page.items.map(i => i['id'])).toEqual([16]);
        const both = (await read(call, 'get_quality_profiles', { detail: 'minimal', limit: 100 })).page;
        expect(both.items.filter(i => i['service'] === 'sonarr')).toHaveLength(sonarrProfiles.length);
    });
});

describe('get_quality_definitions', () => {
    it('lists sizes in MB per minute, lowest quality first, with no maximum shown as null', async () => {
        const { call } = stack({ radarr: fakeArr({ definitions: [...DEFINITIONS].reverse() }) });

        const { page, text } = await read(call, 'get_quality_definitions', { service: 'radarr' });

        expect(page.items.map(i => i['id'])).toEqual([1, 2, 3]);
        expect(page.items[2]).toMatchObject({ minSize: 70, preferredSize: 300, maxSize: null });
        expect(text).toContain('max no limit');
        expect(text).toContain('MB per minute');
    });

    it('filters by id', async () => {
        const { call } = stack({ radarr: fakeArr({ definitions: DEFINITIONS }) });

        expect((await read(call, 'get_quality_definitions', { id: 2 })).page.items.map(i => i['id'])).toEqual([2]);
    });
});
