import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import type { ArrQualityProfileRecord, ServiceAdapter } from '../services/types.ts';
import { targetInput } from './serviceTarget.ts';
import { SETTINGS_TARGET, formatItemsOf, profilarrNote, qualityOptions, stateOf } from './qualitySettings.ts';
import { registerWriteTool, type WriteContext, type WritePlan } from './write.ts';

/**
 * Sets what custom formats score on one quality profile, and the profile's
 * minimum, cutoff and upgrade scores and cutoff quality. Nothing else on the
 * profile moves: the record is read, changed in those fields and sent back
 * whole.
 *
 * `safe` tier, and deliberately not `destructive` like `fix_profile`: the
 * preview shows every old value and the audit row keeps them, so calling the
 * tool again with the old numbers puts the profile back exactly.
 *
 * The checks mirror the ones the arr makes on `PUT /qualityprofile` (a cutoff
 * that is an allowed quality or group, an upgrade increase of at least 1, a
 * minimum score some release could reach), so a mistake is refused at the
 * preview with a reason instead of at the confirm with a 400.
 */

const InputSchema = z.object({
    ...targetInput(SETTINGS_TARGET),
    profile: z.number().int().describe('The profile id, from get_quality_profiles.'),
    scores: z
        .array(
            z.strictObject({
                format: z.number().int().describe('Custom format id.'),
                score: z.number().int().describe('Its score on this profile; 0 is neutral, negative is unwanted.')
            })
        )
        .min(1)
        .optional()
        .describe('Formats to score. Any not listed keep their score.'),
    min_format_score: z.number().int().optional().describe('Lowest total score a release may have and still be grabbed.'),
    cutoff_format_score: z.number().int().optional().describe('The total score at which upgrades stop.'),
    min_upgrade_format_score: z.number().int().min(1).optional().describe('How much higher a release must score to replace the file (at least 1).'),
    cutoff: z.number().int().optional().describe('The quality or group upgrades stop at: its id from get_quality_profiles `qualities`. Must be one the profile allows.')
});

type Args = z.infer<typeof InputSchema>;

type ScoreChange = { format: number; name: string; from: number; to: number };
type ScalarChange = { field: string; label: string; from: number; to: number };

/** The argument that sets each field of the profile, and what the arr's own screen calls it. */
const SCALARS = [
    ['min_format_score', 'minFormatScore', 'Minimum custom format score'],
    ['cutoff_format_score', 'cutoffFormatScore', 'Upgrade-until custom format score'],
    ['min_upgrade_format_score', 'minUpgradeFormatScore', 'Minimum custom format score increase for an upgrade']
] as const;

const INT32 = 2_147_483_647;
const inRange = (n: number, what: string): void => {
    if (n > INT32 || n < -INT32 - 1) throw new Error(`${what} is ${n}, outside what the arr stores (a 32-bit integer).`);
};

/** What the preview rests on, in the words of the tool's own arguments. */
type Request = Pick<Args, 'scores' | 'min_format_score' | 'cutoff_format_score' | 'min_upgrade_format_score' | 'cutoff'>;

/**
 * The profile with the request applied, and what that changed. Pure: plan
 * runs it on the preview's read and apply runs it again on a fresh one.
 */
function build(now: ArrQualityProfileRecord, request: Request, id: string) {
    const items = formatItemsOf(now);
    const raw = Array.isArray(now['formatItems']) ? (now['formatItems'] as Record<string, unknown>[]) : [];
    const wanted = new Map<number, number>();
    for (const { format, score } of request.scores ?? []) {
        if (wanted.has(format)) throw new Error(`Custom format ${format} is listed twice in \`scores\`. Give each format once.`);
        inRange(score, `The score for format ${format}`);
        wanted.set(format, score);
    }
    const missing = [...wanted.keys()].filter(f => !items.some(i => i.format === f));
    if (missing.length > 0) {
        throw new ServiceError('NotFound', id, `${id} has no custom format ${missing.join(', ')} on this profile`, {
            remedy: 'Take format ids from get_custom_formats. A profile lists every custom format the instance has.'
        });
    }

    const scores: ScoreChange[] = [];
    const nextItems = raw.map((entry, i) => {
        const item = items[i] as (typeof items)[number];
        const to = wanted.get(item.format);
        if (to === undefined || to === item.score) return entry;
        scores.push({ format: item.format, name: item.name, from: item.score, to });
        return { ...entry, score: to };
    });

    const next: ArrQualityProfileRecord = { ...now, formatItems: nextItems };
    const scalars: ScalarChange[] = [];
    for (const [arg, field, label] of SCALARS) {
        const to = request[arg];
        if (to === undefined) continue;
        inRange(to, label);
        const current = now[field];
        const from = typeof current === 'number' ? current : 0;
        if (to !== from) scalars.push({ field, label, from, to });
        next[field] = to;
    }

    let cutoff: { from: number; to: number; name: string } | undefined;
    if (request.cutoff !== undefined) {
        const options = qualityOptions(now);
        const chosen = options.find(o => o.id === request.cutoff);
        if (chosen === undefined || !chosen.allowed) {
            throw new Error(
                `${request.cutoff} is not an allowed quality or group on this profile, and the arr refuses a cutoff that is not. Allowed: ${options.filter(o => o.allowed).map(o => `${fenceText(o.name, { service: id, field: 'quality' })} (${o.id})`).join(', ') || 'none'}.`
            );
        }
        const currentCutoff = now['cutoff'];
        const from = typeof currentCutoff === 'number' ? currentCutoff : 0;
        if (chosen.id !== from) cutoff = { from, to: chosen.id, name: chosen.name };
        next['cutoff'] = chosen.id;
    }

    // The arr's own rule, run here so the refusal comes with the preview: a minimum no release can reach.
    const after = formatItemsOf(next).map(f => f.score);
    const positive = after.filter(s => s > 0).reduce((a, b) => a + b, 0);
    const best = after.length === 0 ? -Infinity : Math.max(...after);
    const minimum = typeof next['minFormatScore'] === 'number' ? next['minFormatScore'] : 0;
    if (positive < minimum && best < minimum) {
        throw new Error(
            `That leaves the minimum custom format score at ${minimum}, which no release can reach: the positive scores add up to ${positive} and the best single score is ${after.length === 0 ? 'none' : best}. The arr refuses this too ("can never be satisfied"). Lower the minimum or raise a score.`
        );
    }
    return { next, scores, scalars, cutoff };
}

const requestOf = (args: Args): Request => ({
    ...(args.scores === undefined ? {} : { scores: args.scores }),
    ...(args.min_format_score === undefined ? {} : { min_format_score: args.min_format_score }),
    ...(args.cutoff_format_score === undefined ? {} : { cutoff_format_score: args.cutoff_format_score }),
    ...(args.min_upgrade_format_score === undefined ? {} : { min_upgrade_format_score: args.min_upgrade_format_score }),
    ...(args.cutoff === undefined ? {} : { cutoff: args.cutoff })
});

export function registerUpdateProfileFormatScores(server: McpServer, context: WriteContext, adapters: readonly ServiceAdapter[]): void {
    registerWriteTool(server, context, {
        name: 'update_profile_format_scores',
        title: 'Set quality profile scores',
        description:
            "Changes how a Radarr or Sonarr quality profile scores releases: the score of each custom format (`scores`), the minimum score a release needs, the score upgrades stop at, how much better a release must score to replace a file, and the cutoff quality. Everything else on the profile stays. Take ids from get_quality_profiles and get_custom_formats. The preview lists every old and new value, which is also what undoes it; a minimum no release could reach, a format the profile lacks and a cutoff it does not allow are refused. A higher score can replace a file already on disk at the next search. Confirm to apply. Field reference: arr://docs/update_profile_format_scores.",
        inputSchema: InputSchema,
        target: { adapters, to: SETTINGS_TARGET },
        operation: 'update_quality_profile',
        tier: 'safe',

        async plan(args, adapter): Promise<WritePlan> {
            const request = requestOf(args);
            if (Object.keys(request).length === 0) {
                throw new Error('Nothing to change: give `scores`, `min_format_score`, `cutoff_format_score`, `min_upgrade_format_score` or `cutoff`.');
            }

            let now: ArrQualityProfileRecord;
            try {
                now = await adapter.readQualityProfile(args.profile);
            } catch (err) {
                if (!(err instanceof ServiceError) || err.kind !== 'NotFound') throw err;
                const all = await adapter.listQualityProfileRecords();
                throw new ServiceError('NotFound', adapter.id, `${adapter.id} has no quality profile ${args.profile}`, {
                    remedy: `Its profiles are: ${all.map(p => `${fenceText(p.name, { service: adapter.id, field: 'profile' })} (${p.id})`).join(', ') || 'none'}.`
                });
            }

            const { scores, scalars, cutoff } = build(now, request, adapter.id);
            const name = fenceText(now.name, { service: adapter.id, field: 'profile' });
            const target = `${adapter.id}:${now.id}`;
            const changed = scores.length + scalars.length + (cutoff === undefined ? 0 : 1);
            if (changed === 0) {
                return { target, summary: `${name} on ${adapter.id} already has these scores.`, effects: [], noop: true };
            }

            return {
                target,
                summary: `Change ${changed} setting(s) on the quality profile ${name} on ${adapter.id}.`,
                effects: [
                    ...scores.map(s => `Score of ${fenceText(s.name, { service: adapter.id, field: 'format' })} (${s.format}): ${s.from} → ${s.to}.`),
                    ...scalars.map(s => `${s.label}: ${s.from} → ${s.to}.`),
                    ...(cutoff === undefined ? [] : [`Cutoff quality: ${cutoff.from} → ${cutoff.to} (${fenceText(cutoff.name, { service: adapter.id, field: 'quality' })}).`]),
                    'Nothing else on the profile changes. The old values are above and in the audit row: set them again to undo this.',
                    'A release that now scores higher can replace a file already on disk at the next search or RSS grab.',
                    ...profilarrNote(adapters)
                ],
                args: {
                    profile_id: now.id,
                    state: stateOf(now),
                    request,
                    was: { scores: scores.map(s => ({ format: s.format, score: s.from })), scalars: Object.fromEntries(scalars.map(s => [s.field, s.from])), ...(cutoff === undefined ? {} : { cutoff: cutoff.from }) }
                }
            };
        },

        async apply(plan, _args, adapter) {
            const bound = plan.args as { profile_id: number; state: string; request: Request };
            // The profile as it is now: it is sent back whole, so a change made since the preview must not be written over.
            const now = await adapter.readQualityProfile(bound.profile_id);
            const name = fenceText(now.name, { service: adapter.id, field: 'profile' });
            if (stateOf(now) !== bound.state) {
                throw new ServiceError('NotFound', adapter.id, `${name} changed since the preview`, {
                    remedy: 'Run update_profile_format_scores again to preview against the profile as it is now.'
                });
            }
            const { next, scores, scalars, cutoff } = build(now, bound.request, adapter.id);
            await adapter.updateQualityProfile(next);
            return { profile: name, scores: scores.length, settings: scalars.map(s => s.field), ...(cutoff === undefined ? {} : { cutoff: cutoff.to }) };
        }
    });
}
