import { describe, expect, it } from 'vitest';
import { ServiceError } from '../src/core/errors.ts';
import { fenceText } from '../src/core/fence.ts';
import { fakeArr, fixture, stack, type Rec } from './helpers/qualityStack.ts';

/**
 * update_profile_format_scores, through the real write harness against a fake
 * instance (test/helpers/qualityStack.ts). The profile is a trimmed copy of a
 * real Radarr capture; the PUT's answer is the fake's, not a capture.
 */

type Item = { format: number; name: string; score: number };

const CAPTURE = fixture<Rec>('radarr', 'qualityprofile-detail.json');
const CAPTURED_ITEMS = CAPTURE['formatItems'] as Item[];

/** Four scored formats (93, 73, 27, 154), minimum 200000, cutoff 1001, and Remux-1080p (30) allowed as a second quality. */
const PROFILE: Rec = {
    ...CAPTURE,
    formatItems: CAPTURED_ITEMS.slice(0, 4),
    items: (CAPTURE['items'] as { quality?: { id: number }; allowed: boolean }[]).map(i => (i.quality?.id === 30 ? { ...i, allowed: true } : i))
};

const tier1 = fenceText('1080p Balanced Tier 1', { service: 'radarr', field: 'format' });
const ARGS = { service: 'radarr', profile: 16, scores: [{ format: 93, score: 250000 }] };
const scoreOf = (arr: { data: { profiles: Rec[] } }, format: number): number | undefined =>
    (arr.data.profiles[0]?.['formatItems'] as Item[]).find(i => i.format === format)?.score;

describe('update_profile_format_scores', () => {
    it('previews every old and new value without writing, and issues a token', async () => {
        const arr = fakeArr({ profiles: [PROFILE] });
        const { write } = stack({ radarr: arr });

        const { structuredContent: preview } = await write('update_profile_format_scores', {
            ...ARGS,
            min_format_score: 100000,
            cutoff_format_score: 2000000,
            cutoff: 30
        });

        expect(preview.applied).toBe(false);
        expect(preview.tier).toBe('safe');
        expect(preview.confirm_token).toBeDefined();
        expect(preview.target).toBe('radarr:16');
        expect(preview.effects).toEqual(
            expect.arrayContaining([
                `Score of ${tier1} (93): 161000 → 250000.`,
                'Minimum custom format score: 200000 → 100000.',
                'Upgrade-until custom format score: 1000000 → 2000000.',
                expect.stringContaining('Cutoff quality: 1001 → 30 (')
            ])
        );
        expect(arr.writes()).toEqual([]);
    });

    it('puts the whole profile back with only the asked fields changed', async () => {
        const arr = fakeArr({ profiles: [PROFILE] });
        const { apply } = stack({ radarr: arr });

        const { applied } = await apply('update_profile_format_scores', { ...ARGS, min_format_score: 100000, cutoff: 30 });

        expect(applied.applied).toBe(true);
        expect(arr.writes().map(w => `${w.method} ${w.path}`)).toEqual(['PUT /api/v3/qualityprofile/16']);
        const expected = structuredClone(PROFILE);
        (expected['formatItems'] as Item[])[0] = { ...(expected['formatItems'] as Item[])[0]!, score: 250000 };
        expected['minFormatScore'] = 100000;
        expected['cutoff'] = 30;
        expect(arr.writes()[0]?.body).toEqual(expected);
    });

    it('leaves formats it was not asked about alone', async () => {
        const arr = fakeArr({ profiles: [PROFILE] });
        const { apply } = stack({ radarr: arr });

        await apply('update_profile_format_scores', ARGS);

        expect([73, 27, 154].map(f => scoreOf(arr, f))).toEqual([160000, 700000, 80000]);
        expect(scoreOf(arr, 93)).toBe(250000);
    });

    it('does nothing, with no token, when the profile already has these values', async () => {
        const arr = fakeArr({ profiles: [PROFILE] });
        const { write } = stack({ radarr: arr });

        const { structuredContent: preview } = await write('update_profile_format_scores', { ...ARGS, scores: [{ format: 93, score: 161000 }], min_format_score: 200000 });

        expect(preview.noop).toBe(true);
        expect(preview.confirm_token).toBeUndefined();
        expect(arr.writes()).toEqual([]);
    });

    it('refuses an empty request', async () => {
        const { write } = stack({ radarr: fakeArr({ profiles: [PROFILE] }) });

        await expect(write('update_profile_format_scores', { service: 'radarr', profile: 16 })).rejects.toThrow(/Nothing to change/);
    });

    it('refuses a format the profile does not list', async () => {
        const arr = fakeArr({ profiles: [PROFILE] });
        const { write } = stack({ radarr: arr });

        await expect(write('update_profile_format_scores', { ...ARGS, scores: [{ format: 9999, score: 1 }] })).rejects.toThrow(/has no custom format 9999/);
        expect(arr.writes()).toEqual([]);
    });

    it('refuses a format listed twice', async () => {
        const { write } = stack({ radarr: fakeArr({ profiles: [PROFILE] }) });

        await expect(
            write('update_profile_format_scores', { ...ARGS, scores: [{ format: 93, score: 1 }, { format: 93, score: 2 }] })
        ).rejects.toThrow(/listed twice/);
    });

    it('names the profiles there are when the id is wrong', async () => {
        const { write } = stack({ radarr: fakeArr({ profiles: [PROFILE] }) });

        await expect(write('update_profile_format_scores', { ...ARGS, profile: 99 })).rejects.toThrow(/has no quality profile 99.*\(16\)/s);
    });

    it('refuses a cutoff the profile does not allow, and one it does not have', async () => {
        const { write } = stack({ radarr: fakeArr({ profiles: [PROFILE] }) });

        // 31 is Remux-2160p in the capture, not allowed; 424242 is not on the profile at all.
        await expect(write('update_profile_format_scores', { ...ARGS, cutoff: 31 })).rejects.toThrow(/not an allowed quality or group/);
        await expect(write('update_profile_format_scores', { ...ARGS, cutoff: 424242 })).rejects.toThrow(/not an allowed quality or group/);
    });

    it('refuses a minimum no release can reach, at the preview', async () => {
        const arr = fakeArr({ profiles: [PROFILE] });
        const { write } = stack({ radarr: arr });

        // After the change the positive scores add up to 250000 + 160000 + 700000 + 80000 = 1,190,000, and the best is 700000.
        await expect(write('update_profile_format_scores', { ...ARGS, min_format_score: 5_000_000 })).rejects.toThrow(/no release can reach/);
        expect(arr.writes()).toEqual([]);
    });

    it('refuses a score outside 32 bits, and an upgrade increase below 1', async () => {
        const { write } = stack({ radarr: fakeArr({ profiles: [PROFILE] }) });

        await expect(write('update_profile_format_scores', { ...ARGS, scores: [{ format: 93, score: 2 ** 31 }] })).rejects.toThrow(/32-bit/);
        await expect(write('update_profile_format_scores', { ...ARGS, min_upgrade_format_score: 0 })).rejects.toThrow();
    });

    it('refuses a profile that changes between the confirm check and the write', async () => {
        const arr = fakeArr({ profiles: [PROFILE] });
        const { write } = stack({ radarr: arr });
        const { structuredContent: preview } = await write('update_profile_format_scores', ARGS);

        // The confirm reads the profile twice: to plan again, then in apply. Edit it under the second read.
        let reads = 0;
        arr.hooks.before = call => {
            if (call.method === 'GET' && call.path === '/api/v3/qualityprofile/16' && ++reads === 2) {
                const edited = structuredClone(PROFILE);
                (edited['formatItems'] as Item[])[1]!.score = 1;
                arr.data.profiles[0] = edited;
            }
            return undefined;
        };

        await expect(write('update_profile_format_scores', { ...ARGS, confirm: preview.confirm_token })).rejects.toThrow(/changed since the preview/);
        expect(arr.writes()).toEqual([]);
    });

    it('records the old values in the audit row, which is what undoes it', async () => {
        const arr = fakeArr({ profiles: [PROFILE] });
        const { apply, audit } = stack({ radarr: arr });

        await apply('update_profile_format_scores', { ...ARGS, min_format_score: 100000 });

        const row = audit.recent().find(r => r.tool === 'update_profile_format_scores' && r.outcome === 'applied');
        const was = (JSON.parse(row?.args ?? '{}') as { was?: { scores?: unknown; scalars?: unknown } }).was;
        expect(was?.scores).toEqual([{ format: 93, score: 161000 }]);
        expect(was?.scalars).toEqual({ minFormatScore: 200000 });
    });

    it('is refused without the safe_write grant', async () => {
        const arr = fakeArr({ profiles: [PROFILE] });
        const { apply } = stack({ radarr: arr }, { safeWrite: false });

        await expect(apply('update_profile_format_scores', ARGS)).rejects.toBeInstanceOf(ServiceError);
        expect(arr.writes()).toEqual([]);
    });

    it('reaches Sonarr on the same path', async () => {
        const sonarr = fixture<Rec[]>('sonarr', 'qualityprofile.json')[0]!;
        const first = (sonarr['formatItems'] as Item[])[0]!;
        const arr = fakeArr({ profiles: [sonarr] });
        const { apply } = stack({ sonarr: arr });

        await apply('update_profile_format_scores', { service: 'sonarr', profile: sonarr.id, scores: [{ format: first.format, score: first.score + 5 }] });

        expect(arr.writes().map(w => `${w.method} ${w.path}`)).toEqual([`PUT /api/v3/qualityprofile/${sonarr.id}`]);
    });
});
