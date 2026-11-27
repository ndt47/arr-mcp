import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { ServiceError } from '../core/errors.ts';
import type { ArrQualityDefinitionRecord, ServiceAdapter } from '../services/types.ts';
import { targetInput } from './serviceTarget.ts';
import { SETTINGS_TARGET, definitionView, profilarrNote, sizeText } from './qualitySettings.ts';
import { registerWriteTool, type WriteContext, type WritePlan } from './write.ts';

/**
 * Sets the minimum, preferred and maximum size of one or more qualities, in
 * megabytes per minute of runtime. Sent as one bulk request, which is what the
 * arr's own settings page saves with: either every change lands or none does.
 *
 * `safe` tier: the preview lists every old size and the audit row keeps them.
 * A size limit is checked against a release when it is considered, and no
 * file on disk is touched.
 */

type Sizes = { min: number | null; preferred: number | null; max: number | null };

const Size = z.number().min(0);

const InputSchema = z.object({
    ...targetInput(SETTINGS_TARGET),
    definitions: z
        .array(
            z.strictObject({
                id: z.number().int().describe('The quality definition id, from get_quality_definitions.'),
                min_size: Size.optional().describe('Smallest acceptable release, MB per minute of runtime.'),
                preferred_size: Size.nullable().optional().describe('The size to aim for, MB per minute; null to unset.'),
                max_size: Size.nullable().optional().describe('Largest acceptable release, MB per minute; null for no limit.')
            })
        )
        .min(1)
        .describe('One entry per quality. A size left out keeps its value.')
});

const sizesOf = (r: ArrQualityDefinitionRecord): Sizes => ({
    min: typeof r.minSize === 'number' ? r.minSize : null,
    preferred: typeof r.preferredSize === 'number' ? r.preferredSize : null,
    max: typeof r.maxSize === 'number' ? r.maxSize : null
});

const same = (a: Sizes, b: Sizes): boolean => a.min === b.min && a.preferred === b.preferred && a.max === b.max;

/** The arr's own ordering rule (minimum, then preferred, then maximum), so a bad set is refused at the preview. */
function checkOrder(label: string, s: Sizes): void {
    if (s.min !== null && s.preferred !== null && s.min > s.preferred) {
        throw new Error(`${label}: the minimum (${s.min}) is above the preferred size (${s.preferred}).`);
    }
    if (s.preferred !== null && s.max !== null && s.preferred > s.max) {
        throw new Error(`${label}: the preferred size (${s.preferred}) is above the maximum (${s.max}).`);
    }
    if (s.min !== null && s.max !== null && s.min > s.max) {
        throw new Error(`${label}: the minimum (${s.min}) is above the maximum (${s.max}).`);
    }
}

type Change = { id: number; quality: string; from: Sizes; to: Sizes };

export function registerUpdateQualityDefinition(server: McpServer, context: WriteContext, adapters: readonly ServiceAdapter[]): void {
    registerWriteTool(server, context, {
        name: 'update_quality_definition',
        title: 'Set quality size limits',
        description:
            "Sets the minimum, preferred and maximum size of Radarr or Sonarr qualities, in megabytes per minute of runtime, for one or several in a single confirmed call. `null` on the maximum is no limit. Sizes left out keep their value. Take ids from get_quality_definitions. Minimum above preferred above maximum is refused, as the arr refuses it; its own upper limit is the arr's to enforce, and a rejection arrives with the confirm. The preview lists every old size, which is also how to undo it. No file on disk is touched. Field reference: arr://docs/update_quality_definition.",
        inputSchema: InputSchema,
        target: { adapters, to: SETTINGS_TARGET },
        operation: 'update_quality_definition',
        tier: 'safe',

        async plan({ definitions }, adapter): Promise<WritePlan> {
            const all = await adapter.listQualityDefinitions();
            const seen = new Set<number>();
            const changes: Change[] = [];

            for (const req of definitions) {
                if (seen.has(req.id)) throw new Error(`Quality definition ${req.id} is listed twice. Give each once.`);
                seen.add(req.id);
                const now = all.find(d => d.id === req.id);
                if (now === undefined) {
                    throw new ServiceError('NotFound', adapter.id, `${adapter.id} has no quality definition ${req.id}`, {
                        remedy: `Take ids from get_quality_definitions. It has: ${all.map(d => `${definitionView(adapter.id, d).quality} (${d.id})`).join(', ') || 'none'}.`
                    });
                }
                const quality = definitionView(adapter.id, now).quality;
                const from = sizesOf(now);
                const to: Sizes = {
                    min: req.min_size ?? from.min,
                    preferred: req.preferred_size === undefined ? from.preferred : req.preferred_size,
                    max: req.max_size === undefined ? from.max : req.max_size
                };
                checkOrder(`Quality ${quality} (${req.id})`, to);
                if (!same(from, to)) changes.push({ id: req.id, quality, from, to });
            }

            const target = changes.length === 0 ? adapter.id : `${adapter.id}:${changes.map(c => c.id).join(',')}`;
            if (changes.length === 0) {
                return { target, summary: `These quality sizes on ${adapter.id} are already set.`, effects: [], noop: true };
            }

            return {
                target,
                summary: `Change the size limits of ${changes.length} quality definition(s) on ${adapter.id}.`,
                effects: [
                    ...changes.map(c => {
                        const parts = (['min', 'preferred', 'max'] as const)
                            .filter(k => c.from[k] !== c.to[k])
                            .map(k => `${k} ${sizeText(c.from[k], k === 'max' ? 'no limit' : 'unset')} → ${sizeText(c.to[k], k === 'max' ? 'no limit' : 'unset')}`);
                        return `${c.quality} (${c.id}): ${parts.join(', ')} MB per minute.`;
                    }),
                    'A release outside these limits is rejected when it is next considered; no file on disk is touched.',
                    'The old sizes are above and in the audit row: set them again to undo this.',
                    ...profilarrNote(adapters)
                ],
                args: { changes: changes.map(c => ({ id: c.id, from: c.from, to: c.to })) }
            };
        },

        async apply(plan, _args, adapter) {
            const bound = (plan.args as { changes: { id: number; from: Sizes; to: Sizes }[] }).changes;
            const all = await adapter.listQualityDefinitions();
            const records: ArrQualityDefinitionRecord[] = [];
            for (const c of bound) {
                const now = all.find(d => d.id === c.id);
                if (now === undefined || !same(sizesOf(now), c.from)) {
                    throw new ServiceError('NotFound', adapter.id, `quality definition ${c.id} changed or was removed since the preview`, {
                        remedy: 'Run update_quality_definition again to preview against the sizes as they are now.'
                    });
                }
                records.push({ ...now, minSize: c.to.min, preferredSize: c.to.preferred, maxSize: c.to.max });
            }
            await adapter.updateQualityDefinitions(records);
            return { updated: records.map(r => r.id) };
        }
    });
}
