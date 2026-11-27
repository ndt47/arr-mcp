import { describe, expect, it } from 'vitest';
import { ServiceError } from '../src/core/errors.ts';
import { fenceText } from '../src/core/fence.ts';
import { HDR10_PLUS, NO_DUTCH, fakeArr, format, spec, stack } from './helpers/qualityStack.ts';
import { jsonResponse } from './helpers/serve.ts';

/**
 * create_custom_format and update_custom_format, through the real write
 * harness against a fake instance (test/helpers/qualityStack.ts). The fake's
 * custom formats and condition schema are built from the API's published
 * shapes, not captured: see docs/writes.md, "Not yet run against a live
 * service".
 */

/** A custom format as TRaSH Guides publishes it: `fields` an object, a `trash_*` key or three riding along. */
const TRASH = {
    trash_id: '00000000000000000000000000000000',
    trash_scores: { default: 100 },
    trash_description: 'Release names that say HDR10+.',
    name: 'DV HDR10+',
    includeCustomFormatWhenRenaming: false,
    specifications: [
        { name: 'HDR10Plus', implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: { value: '\\bHDR10(\\+|P(lus)?)\\b' } },
        { name: 'Not Dutch', implementation: 'LanguageSpecification', negate: true, required: false, fields: { value: 7, exceptLanguage: false } }
    ]
};

const ARGS = { service: 'radarr', custom_format: TRASH };

describe('create_custom_format', () => {
    it('previews the format without writing and issues a token', async () => {
        const arr = fakeArr({ formats: [HDR10_PLUS] });
        const { write } = stack({ radarr: arr });

        const { structuredContent: preview, content } = await write('create_custom_format', ARGS);

        expect(preview.applied).toBe(false);
        expect(preview.tier).toBe('safe');
        expect(preview.confirm_token).toBeDefined();
        expect(preview.summary).toContain('with 2 condition(s)');
        expect(preview.effects).toEqual(
            expect.arrayContaining([
                expect.stringContaining(`Condition: ${fenceText('HDR10Plus', { service: 'radarr', field: 'condition' })} [ReleaseTitleSpecification] value=`),
                expect.stringContaining(`Condition: not ${fenceText('Not Dutch', { service: 'radarr', field: 'condition' })} [LanguageSpecification] value=7 exceptLanguage=false`),
                expect.stringContaining('starts at a score of 0 on every quality profile'),
                'Ignored guide keys: trash_description, trash_id, trash_scores. Guide keys beginning `trash_` are ignored. A guide\'s suggested scores (`trash_scores`) are not applied: score the format with update_profile_format_scores.'
            ])
        );
        expect(content[0]?.text).toContain('confirm');
        expect(arr.writes()).toEqual([]);
    });

    it('posts the guide JSON with fields as the arr takes them, and nothing of the trash_ keys', async () => {
        const arr = fakeArr({ formats: [HDR10_PLUS] });
        const { apply } = stack({ radarr: arr });

        const { applied } = await apply('create_custom_format', ARGS);

        expect(applied.applied).toBe(true);
        expect(arr.writes()).toHaveLength(1);
        expect(arr.writes()[0]).toEqual({
            method: 'POST',
            path: '/api/v3/customformat',
            body: {
                name: 'DV HDR10+',
                includeCustomFormatWhenRenaming: false,
                specifications: [
                    {
                        name: 'HDR10Plus',
                        implementation: 'ReleaseTitleSpecification',
                        negate: false,
                        required: false,
                        // The backslashes survive the round trip exactly.
                        fields: [{ name: 'value', value: '\\bHDR10(\\+|P(lus)?)\\b' }]
                    },
                    {
                        name: 'Not Dutch',
                        implementation: 'LanguageSpecification',
                        negate: true,
                        required: false,
                        fields: [
                            { name: 'value', value: 7 },
                            { name: 'exceptLanguage', value: false }
                        ]
                    }
                ]
            }
        });
        expect(applied.result).toEqual({ id: 8, name: expect.stringContaining('DV HDR10+'), conditions: 2 });
        expect(applied.next_steps?.[0]?.tool).toBe('get_quality_profiles');
    });

    it('records the apply in the audit trail', async () => {
        const arr = fakeArr();
        const { apply, audit } = stack({ radarr: arr });

        await apply('create_custom_format', ARGS);

        const row = audit.recent().find(r => r.tool === 'create_custom_format' && r.outcome === 'applied');
        expect(row).toBeDefined();
        expect(row?.tier).toBe('safe');
        expect(JSON.stringify(row?.args)).toContain('HDR10Plus');
    });

    it('reaches Sonarr on the same path', async () => {
        const arr = fakeArr();
        const { apply } = stack({ sonarr: arr });

        await apply('create_custom_format', { ...ARGS, service: 'sonarr' });

        expect(arr.writes().map(w => `${w.method} ${w.path}`)).toEqual(['POST /api/v3/customformat']);
    });

    it('refuses a name the instance already has, naming the format that has it', async () => {
        const arr = fakeArr({ formats: [HDR10_PLUS] });
        const { write } = stack({ radarr: arr });

        await expect(write('create_custom_format', { ...ARGS, custom_format: { ...TRASH, name: 'HDR10+' } })).rejects.toThrow(/already has a custom format named .*HDR10\+.* \(id 7\)/);
        expect(arr.writes()).toEqual([]);
    });

    it('refuses a condition type the instance does not offer, and lists what it does', async () => {
        const arr = fakeArr();
        const { write } = stack({ radarr: arr });
        const bad = { ...TRASH, specifications: [{ ...TRASH.specifications[0], implementation: 'NoSuchSpecification' }] };

        await expect(write('create_custom_format', { ...ARGS, custom_format: bad })).rejects.toThrow(/NoSuchSpecification, which this instance does not offer\. It offers: ReleaseTitleSpecification, LanguageSpecification/);
        expect(arr.writes()).toEqual([]);
    });

    it('refuses a misspelt field instead of letting the arr save the default', async () => {
        const arr = fakeArr();
        const { write } = stack({ radarr: arr });
        const bad = { ...TRASH, specifications: [{ name: 'Not Dutch', implementation: 'LanguageSpecification', negate: true, required: false, fields: { value: 7, exceptlanguage: true } }] };

        await expect(write('create_custom_format', { ...ARGS, custom_format: bad })).rejects.toThrow(/has no field exceptlanguage\. It reads: value, exceptLanguage/);
        expect(arr.writes()).toEqual([]);
    });

    it('refuses to check against a schema that lists nothing, since every condition would pass', async () => {
        const arr = fakeArr({ schema: [] });
        const { write } = stack({ radarr: arr });

        await expect(write('create_custom_format', ARGS)).rejects.toThrow(/listed no condition types .* nothing was changed/);
        expect(arr.writes()).toEqual([]);
    });

    it('refuses a key it does not know, so a misspelt one is not dropped silently', async () => {
        const arr = fakeArr();
        const { write } = stack({ radarr: arr });

        await expect(write('create_custom_format', { ...ARGS, custom_format: { ...TRASH, includeCustomFormatWhenRenameing: true } })).rejects.toThrow(
            /Unknown key\(s\) in the custom format: includeCustomFormatWhenRenameing/
        );
        expect(arr.writes()).toEqual([]);
    });

    it.each([
        ['an unknown condition key', { ...TRASH.specifications[0], negated: true }],
        ['a condition with no name', { ...TRASH.specifications[0], name: undefined }],
        ['a condition with a list for fields, which is the arr shape and not the guide shape', { ...TRASH.specifications[0], fields: [{ name: 'value', value: 'x' }] }]
    ])('refuses %s at the input schema', async (_what, bad) => {
        const { write } = stack({ radarr: fakeArr() });

        await expect(write('create_custom_format', { ...ARGS, custom_format: { ...TRASH, specifications: [bad] } })).rejects.toThrow();
    });

    it('refuses a format with no conditions, as the arr does', async () => {
        const { write } = stack({ radarr: fakeArr() });

        await expect(write('create_custom_format', { ...ARGS, custom_format: { ...TRASH, specifications: [] } })).rejects.toThrow();
    });

    it('refuses a blank format or condition name before the arr does', async () => {
        const { write } = stack({ radarr: fakeArr() });

        await expect(write('create_custom_format', { ...ARGS, custom_format: { ...TRASH, name: '   ' } })).rejects.toThrow(/needs a name/);
        await expect(
            write('create_custom_format', { ...ARGS, custom_format: { ...TRASH, specifications: [{ ...TRASH.specifications[0], name: '  ' }] } })
        ).rejects.toThrow(/Condition 1 needs a name/);
    });

    it('takes the fence off text copied out of a read, restoring the angle brackets a regex needs', async () => {
        const arr = fakeArr();
        const { apply } = stack({ radarr: arr });
        const regex = '(?<hc>HC|SUBBED)\\b';
        const copied = {
            name: fenceText('Hardcoded Subs', { service: 'radarr', field: 'format' }),
            includeCustomFormatWhenRenaming: false,
            specifications: [{ name: fenceText('HC', { service: 'radarr', field: 'condition' }), implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: { value: fenceText(regex, { service: 'radarr', field: 'value' }) } }]
        };
        expect(copied.specifications[0]?.fields.value).not.toContain('<hc>');

        await apply('create_custom_format', { ...ARGS, custom_format: copied });

        const body = arr.writes()[0]?.body as { name: string; specifications: { name: string; fields: { value: string }[] }[] };
        expect(body.name).toBe('Hardcoded Subs');
        expect(body.specifications[0]?.name).toBe('HC');
        expect(body.specifications[0]?.fields[0]?.value).toBe(regex);
    });

    it('refuses text a read cut short rather than saving half a regex', async () => {
        const arr = fakeArr();
        const { write } = stack({ radarr: arr });
        const cut = fenceText('a'.repeat(2500), { service: 'radarr', field: 'value' });
        const bad = { ...TRASH, specifications: [{ ...TRASH.specifications[0], fields: { value: cut } }] };

        await expect(write('create_custom_format', { ...ARGS, custom_format: bad })).rejects.toThrow(/was cut short by a read/);
        expect(arr.writes()).toEqual([]);
    });

    it('is not offered for a service it does not cover', async () => {
        const { write } = stack({ radarr: fakeArr() });

        await expect(write('create_custom_format', { ...ARGS, service: 'lidarr' })).rejects.toThrow();
        await expect(write('create_custom_format', { ...ARGS, service: 'whisparr' })).rejects.toThrow();
    });

    it('is refused without the safe_write grant, and writes nothing', async () => {
        const arr = fakeArr();
        const { write, apply } = stack({ radarr: arr }, { safeWrite: false });

        await expect(write('create_custom_format', ARGS)).rejects.toSatisfy((e: unknown) => e instanceof ServiceError && e.kind === 'PermissionDenied');
        await expect(apply('create_custom_format', ARGS)).rejects.toBeInstanceOf(ServiceError);
        expect(arr.writes()).toEqual([]);
    });

    it('answers a dry run without a token, even where the write would be refused', async () => {
        const { write } = stack({ radarr: fakeArr() }, { safeWrite: false });

        const { structuredContent: dry } = await write('create_custom_format', { ...ARGS, dry_run: true });

        expect(dry.confirm_token).toBeUndefined();
        expect(dry.permission.allowed).toBe(false);
        expect(dry.applied).toBe(false);
    });

    it('reports the arr refusing the write, and settles the audit row as failed', async () => {
        const arr = fakeArr();
        arr.hooks.before = call => (call.method === 'POST' ? jsonResponse([{ propertyName: 'Specifications', errorMessage: 'Invalid regular expression' }], 400) : undefined);
        const { apply, audit } = stack({ radarr: arr });

        await expect(apply('create_custom_format', ARGS)).rejects.toThrow();

        const row = audit.recent().find(r => r.tool === 'create_custom_format' && r.outcome === 'failed');
        expect(row).toBeDefined();
        expect(arr.data.formats).toEqual([]);
    });

    it('does not carry a token over to a different format', async () => {
        const arr = fakeArr();
        const { write } = stack({ radarr: arr });
        const { structuredContent: preview } = await write('create_custom_format', ARGS);

        const { structuredContent: other } = await write('create_custom_format', { ...ARGS, custom_format: { ...TRASH, name: 'Something else' }, confirm: preview.confirm_token });

        expect(other.applied).toBe(false);
        expect(other.confirm_error).toBeDefined();
        expect(arr.writes()).toEqual([]);
    });
});

describe('update_custom_format', () => {
    const UPDATE = { service: 'radarr', id: 8 };
    /** The stored "Not Dutch", as the guide would publish it. */
    const NOT_DUTCH = {
        name: 'Not Dutch',
        includeCustomFormatWhenRenaming: true,
        specifications: [
            { name: 'Dutch', implementation: 'LanguageSpecification', negate: true, required: false, fields: { value: 7, exceptLanguage: false } },
            { name: 'Any x265', implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: { value: 'x265' } }
        ]
    };

    it('says nothing is to do, and asks for no confirm, when the format already matches', async () => {
        const arr = fakeArr({ formats: [HDR10_PLUS, NO_DUTCH] });
        const { write } = stack({ radarr: arr });

        const { structuredContent: out, content } = await write('update_custom_format', { ...UPDATE, custom_format: NOT_DUTCH });

        expect(out.noop).toBe(true);
        expect(out.confirm_token).toBeUndefined();
        expect(content[0]?.text).toContain('already matches this');
        expect(arr.writes()).toEqual([]);
    });

    it('lists each condition added, removed and changed, with the old value', async () => {
        const arr = fakeArr({ formats: [HDR10_PLUS, NO_DUTCH] });
        const { write } = stack({ radarr: arr });
        const next = {
            name: 'No Dutch',
            includeCustomFormatWhenRenaming: false,
            specifications: [
                // exceptLanguage flips, negate flips
                { name: 'Dutch', implementation: 'LanguageSpecification', negate: false, required: true, fields: { value: 7, exceptLanguage: true } },
                // "Any x265" is gone; a new one arrives
                { name: 'Remux', implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: { value: 'remux' } }
            ]
        };

        const { structuredContent: preview } = await write('update_custom_format', { ...UPDATE, custom_format: next });

        expect(preview.effects.join('\n')).toMatch(/Name: .*Not Dutch.* → .*No Dutch/);
        expect(preview.effects).toEqual(
            expect.arrayContaining([
                'Included in file names when renaming: true → false.',
                expect.stringMatching(/Condition .*Dutch.*: negate true → false\./),
                expect.stringMatching(/Condition .*Dutch.*: required false → true\./),
                expect.stringMatching(/Condition .*Dutch.*: exceptLanguage false → true\./),
                expect.stringMatching(/Adds the condition .*Remux.* \(ReleaseTitleSpecification\)\./),
                expect.stringMatching(/Removes the condition .*Any x265.* \(ReleaseTitleSpecification\)\./),
                expect.stringContaining('Scores on the profiles are untouched')
            ])
        );
        expect(arr.writes()).toEqual([]);
    });

    it('shows both the old and the new regular expression when one changes', async () => {
        const arr = fakeArr({ formats: [NO_DUTCH] });
        const { write } = stack({ radarr: arr });
        const next = { ...NOT_DUTCH, specifications: [NOT_DUTCH.specifications[0], { ...NOT_DUTCH.specifications[1], fields: { value: 'x265|HEVC' } }] };

        const { structuredContent: preview } = await write('update_custom_format', { ...UPDATE, custom_format: next });

        expect(preview.effects.find(e => e.includes('Any x265'))).toMatch(/value .*x265.* → .*x265\|HEVC/);
    });

    it('puts the format back whole with only name, renaming and conditions replaced, keeping a field it has no name for', async () => {
        const stored = { ...NO_DUTCH, someFieldNewerThanThisCode: { keep: true } };
        const arr = fakeArr({ formats: [HDR10_PLUS, stored] });
        const { apply } = stack({ radarr: arr });
        const next = { ...NOT_DUTCH, specifications: [NOT_DUTCH.specifications[0], { ...NOT_DUTCH.specifications[1], fields: { value: 'x265|HEVC' } }] };

        const { applied } = await apply('update_custom_format', { ...UPDATE, custom_format: next });

        expect(applied.applied).toBe(true);
        expect(arr.writes()).toHaveLength(1);
        const put = arr.writes()[0];
        expect(put?.method).toBe('PUT');
        expect(put?.path).toBe('/api/v3/customformat/8');
        expect(put?.body).toEqual({
            id: 8,
            name: 'Not Dutch',
            includeCustomFormatWhenRenaming: true,
            someFieldNewerThanThisCode: { keep: true },
            specifications: [
                { name: 'Dutch', implementation: 'LanguageSpecification', negate: true, required: false, fields: [{ name: 'value', value: 7 }, { name: 'exceptLanguage', value: false }] },
                { name: 'Any x265', implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: [{ name: 'value', value: 'x265|HEVC' }] }
            ]
        });
        // The other format and every profile are untouched.
        expect(arr.data.formats.find(f => f.id === 7)).toEqual(HDR10_PLUS);
        expect(arr.writes().filter(w => w.path.includes('qualityprofile'))).toEqual([]);
    });

    it('takes a format back from get_custom_formats `detail: "full"` and finds nothing to change', async () => {
        const arr = fakeArr({ formats: [NO_DUTCH, HDR10_PLUS] });
        const { call, write } = stack({ radarr: arr });
        const read = await call('get_custom_formats', { service: 'radarr', id: 8, detail: 'full' });
        const item = (read.structuredContent as { items: { name: string; includeCustomFormatWhenRenaming: boolean; specifications: unknown[] }[] }).items[0]!;

        // What a model copies: the three keys, fenced text and all.
        const { structuredContent: out } = await write('update_custom_format', {
            ...UPDATE,
            custom_format: { name: item.name, includeCustomFormatWhenRenaming: item.includeCustomFormatWhenRenaming, specifications: item.specifications }
        });

        expect(item.name).toContain('<<untrusted:');
        expect(out.noop).toBe(true);
    });

    it('refuses the whole read item, with its own keys named, since only the three belong', async () => {
        const arr = fakeArr({ formats: [NO_DUTCH] });
        const { call, write } = stack({ radarr: arr });
        const read = await call('get_custom_formats', { service: 'radarr', id: 8, detail: 'full' });
        const item = (read.structuredContent as { items: Record<string, unknown>[] }).items[0]!;

        await expect(write('update_custom_format', { ...UPDATE, custom_format: item })).rejects.toThrow(/Unknown key\(s\) in the custom format: service, id, conditions/);
    });

    it('refuses an id the instance does not have, pointing at the read', async () => {
        const arr = fakeArr({ formats: [HDR10_PLUS] });
        const { write } = stack({ radarr: arr });

        await expect(write('update_custom_format', { ...UPDATE, id: 99, custom_format: NOT_DUTCH })).rejects.toSatisfy(
            (e: unknown) => e instanceof ServiceError && e.kind === 'NotFound' && /no custom format 99/.test(e.message)
        );
    });

    it('refuses a name another format has, and allows keeping its own', async () => {
        const arr = fakeArr({ formats: [HDR10_PLUS, NO_DUTCH] });
        const { write } = stack({ radarr: arr });

        await expect(write('update_custom_format', { ...UPDATE, custom_format: { ...NOT_DUTCH, name: 'HDR10+' } })).rejects.toThrow(/another custom format named .*HDR10\+.* \(id 7\)/);

        const { structuredContent: ok } = await write('update_custom_format', { ...UPDATE, custom_format: { ...NOT_DUTCH, includeCustomFormatWhenRenaming: false } });
        expect(ok.confirm_token).toBeDefined();
    });

    it('checks conditions against the instance schema here too', async () => {
        const arr = fakeArr({ formats: [NO_DUTCH] });
        const { write } = stack({ radarr: arr });
        const bad = { ...NOT_DUTCH, specifications: [{ ...NOT_DUTCH.specifications[0], fields: { value: 7, exceptlanguage: false } }] };

        await expect(write('update_custom_format', { ...UPDATE, custom_format: bad })).rejects.toThrow(/has no field exceptlanguage/);
        expect(arr.writes()).toEqual([]);
    });

    it('refuses, at the confirm, a format that changed after the preview, and writes nothing', async () => {
        const arr = fakeArr({ formats: [NO_DUTCH] });
        const { write } = stack({ radarr: arr });
        const next = { ...NOT_DUTCH, includeCustomFormatWhenRenaming: false };
        const { structuredContent: preview } = await write('update_custom_format', { ...UPDATE, custom_format: next });

        // Someone edits it in the arr's own screen.
        arr.data.formats[0] = format(8, 'Not Dutch', [spec('Dutch', 'LanguageSpecification', { value: 7, exceptLanguage: false }, { negate: true })], { includeCustomFormatWhenRenaming: true });

        const { structuredContent: second } = await write('update_custom_format', { ...UPDATE, custom_format: next, confirm: preview.confirm_token });

        expect(second.applied).toBe(false);
        expect(second.confirm_error).toBeDefined();
        expect(second.confirm_token).not.toBe(preview.confirm_token);
        expect(arr.writes()).toEqual([]);
    });

    it('refuses a format that changes between the confirm check and the write', async () => {
        const arr = fakeArr({ formats: [NO_DUTCH] });
        const { write } = stack({ radarr: arr });
        const next = { ...NOT_DUTCH, includeCustomFormatWhenRenaming: false };
        const { structuredContent: preview } = await write('update_custom_format', { ...UPDATE, custom_format: next });

        // The preview is done. The confirm reads the list twice: once to plan again (the token must still match), once in apply.
        // Change the format under the second read: the plan saw the original, so the token holds, and apply's own read sees the edit.
        let reads = 0;
        arr.hooks.before = call => {
            if (call.method === 'GET' && call.path === '/api/v3/customformat' && ++reads === 2) {
                arr.data.formats[0] = format(8, 'Not Dutch', [spec('Dutch', 'LanguageSpecification', { value: 7, exceptLanguage: true })], { includeCustomFormatWhenRenaming: true });
            }
            return undefined;
        };

        await expect(write('update_custom_format', { ...UPDATE, custom_format: next, confirm: preview.confirm_token })).rejects.toThrow(/changed or was removed since the preview/);
        expect(arr.writes()).toEqual([]);
    });

    it('records the old conditions in the audit row, which is what undoes the update', async () => {
        const arr = fakeArr({ formats: [NO_DUTCH] });
        const { apply, audit } = stack({ radarr: arr });

        await apply('update_custom_format', { ...UPDATE, custom_format: { ...NOT_DUTCH, includeCustomFormatWhenRenaming: false } });

        const row = audit.recent().find(r => r.tool === 'update_custom_format' && r.outcome === 'applied');
        // The audit table keeps `args` as a JSON string.
        const was = (JSON.parse(row?.args ?? '{}') as { was?: { includeCustomFormatWhenRenaming?: boolean; specifications?: { name: string }[] } }).was;
        expect(was?.includeCustomFormatWhenRenaming).toBe(true);
        expect(was?.specifications?.map(s => s.name)).toEqual(['Dutch', 'Any x265']);
    });

    it('is refused without the safe_write grant', async () => {
        const arr = fakeArr({ formats: [NO_DUTCH] });
        const { apply } = stack({ radarr: arr }, { safeWrite: false });

        await expect(apply('update_custom_format', { ...UPDATE, custom_format: { ...NOT_DUTCH, includeCustomFormatWhenRenaming: false } })).rejects.toBeInstanceOf(ServiceError);
        expect(arr.writes()).toEqual([]);
    });

    it('reaches Sonarr on the same path', async () => {
        const arr = fakeArr({ formats: [NO_DUTCH] });
        const { apply } = stack({ sonarr: arr });

        await apply('update_custom_format', { service: 'sonarr', id: 8, custom_format: { ...NOT_DUTCH, includeCustomFormatWhenRenaming: false } });

        expect(arr.writes().map(w => `${w.method} ${w.path}`)).toEqual(['PUT /api/v3/customformat/8']);
    });
});
