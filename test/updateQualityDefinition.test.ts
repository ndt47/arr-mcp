import { describe, expect, it } from 'vitest';
import { ServiceError } from '../src/core/errors.ts';
import { DEFINITIONS, fakeArr, stack, type Rec } from './helpers/qualityStack.ts';

/**
 * update_quality_definition, through the real write harness against a fake
 * instance (test/helpers/qualityStack.ts). Definitions: 1 WEBDL-1080p 5/90/130,
 * 2 Bluray-1080p 8/150/200, 3 Remux-2160p 70/300/no limit. The fake's shapes
 * are built from the API spec, not captured.
 */

const ARGS = { service: 'radarr', definitions: [{ id: 2, max_size: 250 }] };
const sizes = (arr: { data: { definitions: Rec[] } }, id: number) => {
    const d = arr.data.definitions.find(r => r.id === id);
    return [d?.['minSize'], d?.['preferredSize'], d?.['maxSize']];
};

describe('update_quality_definition', () => {
    it('previews the old and new size without writing, and issues a token', async () => {
        const arr = fakeArr({ definitions: DEFINITIONS });
        const { write } = stack({ radarr: arr });

        const { structuredContent: preview } = await write('update_quality_definition', ARGS);

        expect(preview.applied).toBe(false);
        expect(preview.tier).toBe('safe');
        expect(preview.confirm_token).toBeDefined();
        expect(preview.target).toBe('radarr:2');
        expect(preview.effects).toEqual(expect.arrayContaining([expect.stringMatching(/\(2\): max 200 → 250 MB per minute\./)]));
        expect(arr.writes()).toEqual([]);
    });

    it('sends every changed definition in one bulk PUT, whole, and keeps the sizes left out', async () => {
        const arr = fakeArr({ definitions: DEFINITIONS });
        const { apply } = stack({ radarr: arr });

        const { applied } = await apply('update_quality_definition', {
            service: 'radarr',
            definitions: [
                { id: 2, max_size: 250 },
                { id: 3, preferred_size: 400, max_size: 500 }
            ]
        });

        expect(applied.applied).toBe(true);
        expect(arr.writes().map(w => `${w.method} ${w.path}`)).toEqual(['PUT /api/v3/qualitydefinition/update']);
        expect(sizes(arr, 2)).toEqual([8, 150, 250]);
        expect(sizes(arr, 3)).toEqual([70, 400, 500]);
        expect(sizes(arr, 1)).toEqual([5, 90, 130]);
        // The record goes back whole: the quality it names is still there.
        expect((arr.writes()[0]?.body as Rec[])[0]?.['quality']).toEqual(DEFINITIONS[1]?.['quality']);
    });

    it('takes null as no limit on the maximum, and as unset on the preferred size', async () => {
        const arr = fakeArr({ definitions: DEFINITIONS });
        const { apply } = stack({ radarr: arr });

        await apply('update_quality_definition', { service: 'radarr', definitions: [{ id: 2, preferred_size: null, max_size: null }] });

        expect(sizes(arr, 2)).toEqual([8, null, null]);
    });

    it('does nothing, with no token, when the sizes already match', async () => {
        const arr = fakeArr({ definitions: DEFINITIONS });
        const { write } = stack({ radarr: arr });

        const { structuredContent: preview } = await write('update_quality_definition', { service: 'radarr', definitions: [{ id: 2, min_size: 8, max_size: 200 }] });

        expect(preview.noop).toBe(true);
        expect(preview.confirm_token).toBeUndefined();
        expect(arr.writes()).toEqual([]);
    });

    it('refuses sizes out of order, as the arr does', async () => {
        const arr = fakeArr({ definitions: DEFINITIONS });
        const { write } = stack({ radarr: arr });

        await expect(write('update_quality_definition', { service: 'radarr', definitions: [{ id: 2, min_size: 160 }] })).rejects.toThrow(/minimum \(160\) is above the preferred size \(150\)/);
        await expect(write('update_quality_definition', { service: 'radarr', definitions: [{ id: 2, max_size: 100 }] })).rejects.toThrow(/preferred size \(150\) is above the maximum \(100\)/);
        expect(arr.writes()).toEqual([]);
    });

    it('refuses a negative size, a definition listed twice, and an empty list', async () => {
        const { write } = stack({ radarr: fakeArr({ definitions: DEFINITIONS }) });

        await expect(write('update_quality_definition', { service: 'radarr', definitions: [{ id: 2, min_size: -1 }] })).rejects.toThrow();
        await expect(write('update_quality_definition', { service: 'radarr', definitions: [{ id: 2, max_size: 250 }, { id: 2, max_size: 260 }] })).rejects.toThrow(/listed twice/);
        await expect(write('update_quality_definition', { service: 'radarr', definitions: [] })).rejects.toThrow();
    });

    it('names the definitions there are when an id is wrong', async () => {
        const { write } = stack({ radarr: fakeArr({ definitions: DEFINITIONS }) });

        await expect(write('update_quality_definition', { service: 'radarr', definitions: [{ id: 99, max_size: 10 }] })).rejects.toThrow(/has no quality definition 99.*\(1\).*\(2\).*\(3\)/s);
    });

    it('refuses a definition that changes between the confirm check and the write, and writes none of them', async () => {
        const arr = fakeArr({ definitions: DEFINITIONS });
        const { write } = stack({ radarr: arr });
        const args = { service: 'radarr', definitions: [{ id: 1, max_size: 140 }, { id: 2, max_size: 250 }] };
        const { structuredContent: preview } = await write('update_quality_definition', args);

        // The confirm reads the list twice: to plan again, then in apply. Edit the second definition under the second read.
        let reads = 0;
        arr.hooks.before = call => {
            if (call.method === 'GET' && call.path === '/api/v3/qualitydefinition' && ++reads === 2) {
                arr.data.definitions[1] = { ...arr.data.definitions[1]!, maxSize: 220 };
            }
            return undefined;
        };

        await expect(write('update_quality_definition', { ...args, confirm: preview.confirm_token })).rejects.toThrow(/changed or was removed since the preview/);
        expect(arr.writes()).toEqual([]);
    });

    it('records the old sizes in the audit row, which is what undoes it', async () => {
        const arr = fakeArr({ definitions: DEFINITIONS });
        const { apply, audit } = stack({ radarr: arr });

        await apply('update_quality_definition', ARGS);

        const row = audit.recent().find(r => r.tool === 'update_quality_definition' && r.outcome === 'applied');
        const changes = (JSON.parse(row?.args ?? '{}') as { changes?: { id: number; from: unknown }[] }).changes;
        expect(changes).toEqual([{ id: 2, from: { min: 8, preferred: 150, max: 200 }, to: { min: 8, preferred: 150, max: 250 } }]);
    });

    it('is refused without the safe_write grant', async () => {
        const arr = fakeArr({ definitions: DEFINITIONS });
        const { apply } = stack({ radarr: arr }, { safeWrite: false });

        await expect(apply('update_quality_definition', ARGS)).rejects.toBeInstanceOf(ServiceError);
        expect(arr.writes()).toEqual([]);
    });

    it('reaches Sonarr on the same path', async () => {
        const arr = fakeArr({ definitions: DEFINITIONS });
        const { apply } = stack({ sonarr: arr });

        await apply('update_quality_definition', { service: 'sonarr', definitions: [{ id: 2, max_size: 250 }] });

        expect(arr.writes().map(w => `${w.method} ${w.path}`)).toEqual(['PUT /api/v3/qualitydefinition/update']);
    });
});
