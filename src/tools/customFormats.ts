import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import type { NextStep } from '../core/nextStep.ts';
import type { ServiceAdapter } from '../services/types.ts';
import { targetInput } from './serviceTarget.ts';
import {
    CustomFormatInput,
    SETTINGS_TARGET,
    apiCondition,
    apiDraft,
    checkAgainstSchema,
    conditionChanges,
    conditionsOf,
    plainFormat,
    profilarrNote,
    stateOf,
    type Condition
} from './qualitySettings.ts';
import { registerWriteTool, type WriteContext, type WritePlan } from './write.ts';

/**
 * Creating a custom format and replacing the conditions of one, from the JSON
 * TRaSH Guides publishes. Neither deletes: a format is removed in the arr.
 *
 * `safe` tier. Creating one changes nothing until a profile scores it (the arr
 * adds it to every profile at 0), and an update's preview lists every old
 * condition and the audit row keeps them, so putting a format back is another
 * update.
 *
 * Both check the conditions against the instance's own `/customformat/schema`
 * at the preview. The arr reads each condition's fields by name and leaves a
 * name it does not know at its default without saying so; the check is what
 * stops a misspelt `exceptLanguage` being saved as `false`.
 */

const conditionLine = (service: string, c: Condition): string =>
    `${c.required ? 'required ' : ''}${c.negate ? 'not ' : ''}${fenceText(c.name, { service, field: 'condition' })} [${c.implementation}] ${Object.entries(c.fields)
        .map(([k, v]) => `${k}=${typeof v === 'string' ? fenceText(v, { service, field: k }) : String(v)}`)
        .join(' ')}`;

const GUIDE_NOTE = 'Guide keys beginning `trash_` are ignored. A guide\'s suggested scores (`trash_scores`) are not applied: score the format with update_profile_format_scores.';

// --- create_custom_format -------------------------------------------------

const CreateInput = z.object({
    ...targetInput(SETTINGS_TARGET),
    custom_format: CustomFormatInput
});

export function registerCreateCustomFormat(server: McpServer, context: WriteContext, adapters: readonly ServiceAdapter[]): void {
    registerWriteTool(server, context, {
        name: 'create_custom_format',
        title: 'Create a custom format',
        description:
            'Creates a Radarr or Sonarr custom format from TRaSH Guides JSON: `custom_format` takes the guide\'s object as published, `fields` and all. Checked against the instance\'s own condition types and field names, and refused if the name is taken (update_custom_format changes an existing one). A new format scores 0 on every profile, so nothing changes until update_profile_format_scores gives it a score. It cannot be deleted from here. Confirm to apply. Field reference: arr://docs/create_custom_format.',
        inputSchema: CreateInput,
        target: { adapters, to: SETTINGS_TARGET },
        operation: 'create_custom_format',
        tier: 'safe',

        async plan({ custom_format }, adapter): Promise<WritePlan> {
            const f = plainFormat(custom_format);
            const [existing, schema] = await Promise.all([adapter.listCustomFormats(), adapter.customFormatSchema()]);
            checkAgainstSchema(f.conditions, schema);
            const clash = existing.find(e => e.name === f.name);
            if (clash !== undefined) {
                throw new Error(`${adapter.id} already has a custom format named ${fenceText(f.name, { service: adapter.id, field: 'format' })} (id ${clash.id}). update_custom_format replaces its conditions.`);
            }

            const name = fenceText(f.name, { service: adapter.id, field: 'format' });
            return {
                target: `${adapter.id}:${f.name}`,
                summary: `Create the custom format ${name} on ${adapter.id}, with ${f.conditions.length} condition(s).`,
                effects: [
                    ...f.conditions.map(c => `Condition: ${conditionLine(adapter.id, c)}`),
                    f.includeCustomFormatWhenRenaming ? 'It will be included in file names when renaming.' : 'It will not be included in file names.',
                    'It starts at a score of 0 on every quality profile, so no grab changes until a profile scores it.',
                    ...(f.ignored.length === 0 ? [] : [`Ignored guide keys: ${f.ignored.join(', ')}. ${GUIDE_NOTE}`]),
                    'arr-mcp has no delete: to remove it, use the arr.',
                    ...profilarrNote(adapters)
                ],
                args: { name: f.name, includeCustomFormatWhenRenaming: f.includeCustomFormatWhenRenaming, specifications: f.conditions }
            };
        },

        async apply(plan, _args, adapter) {
            const bound = plan.args as { name: string; includeCustomFormatWhenRenaming: boolean; specifications: Condition[] };
            const created = await adapter.createCustomFormat(
                apiDraft({ name: bound.name, includeCustomFormatWhenRenaming: bound.includeCustomFormatWhenRenaming, conditions: bound.specifications })
            );
            return { id: created.id, name: fenceText(bound.name, { service: adapter.id, field: 'format' }), conditions: bound.specifications.length };
        },

        followUps(outcome, args): NextStep[] {
            const { id } = outcome as { id?: number };
            if (typeof id !== 'number') return [];
            return [
                {
                    tool: 'get_quality_profiles',
                    arguments: { service: args.service, ...(args.instance === undefined ? {} : { instance: args.instance }) },
                    why: `format ${id} scores 0 on every profile until one scores it`
                }
            ];
        }
    });
}

// --- update_custom_format -------------------------------------------------

const UpdateInput = z.object({
    ...targetInput(SETTINGS_TARGET),
    id: z.number().int().describe('The custom format id, from get_custom_formats.'),
    custom_format: CustomFormatInput
});

export function registerUpdateCustomFormat(server: McpServer, context: WriteContext, adapters: readonly ServiceAdapter[]): void {
    registerWriteTool(server, context, {
        name: 'update_custom_format',
        title: 'Update a custom format',
        description:
            'Replaces a Radarr or Sonarr custom format\'s name and conditions with TRaSH Guides JSON: `custom_format` is the whole new format, as get_custom_formats `detail: "full"` shows it or as the guide publishes it; conditions left out are removed. Checked against the instance\'s own condition types and field names. The preview lists each condition added, removed or changed, with old values: that is also how to undo it. Scores are not touched. Confirm to apply. Field reference: arr://docs/update_custom_format.',
        inputSchema: UpdateInput,
        target: { adapters, to: SETTINGS_TARGET },
        operation: 'update_custom_format',
        tier: 'safe',

        async plan({ id, custom_format }, adapter): Promise<WritePlan> {
            const f = plainFormat(custom_format);
            const [all, schema] = await Promise.all([adapter.listCustomFormats(), adapter.customFormatSchema()]);
            const now = all.find(e => e.id === id);
            if (now === undefined) {
                throw new ServiceError('NotFound', adapter.id, `${adapter.id} has no custom format ${id}`, {
                    remedy: 'Take the id from get_custom_formats; create_custom_format adds a new one.'
                });
            }
            const clash = all.find(e => e.name === f.name && e.id !== id);
            if (clash !== undefined) {
                throw new Error(`${adapter.id} already has another custom format named ${fenceText(f.name, { service: adapter.id, field: 'format' })} (id ${clash.id}); names must be unique.`);
            }
            checkAgainstSchema(f.conditions, schema);

            const before = conditionsOf(now);
            const renamed = now.name !== f.name;
            const wasRenaming = now['includeCustomFormatWhenRenaming'] === true;
            const changes = [
                ...(renamed ? [`Name: ${fenceText(now.name, { service: adapter.id, field: 'format' })} → ${fenceText(f.name, { service: adapter.id, field: 'format' })}.`] : []),
                ...(wasRenaming === f.includeCustomFormatWhenRenaming ? [] : [`Included in file names when renaming: ${String(wasRenaming)} → ${String(f.includeCustomFormatWhenRenaming)}.`]),
                ...conditionChanges(adapter.id, before, f.conditions)
            ];
            const target = `${adapter.id}:${now.id}`;
            const name = fenceText(now.name, { service: adapter.id, field: 'format' });
            if (changes.length === 0) {
                return { target, summary: `${name} on ${adapter.id} already matches this.`, effects: [], noop: true };
            }

            return {
                target,
                summary: `Replace the conditions of the custom format ${name} on ${adapter.id}.`,
                effects: [
                    ...changes,
                    'Scores on the profiles are untouched, so the format keeps whatever each profile gives it.',
                    ...(f.ignored.length === 0 ? [] : [`Ignored guide keys: ${f.ignored.join(', ')}. ${GUIDE_NOTE}`]),
                    'The old conditions are above and in the audit row: update again with them to undo this.',
                    ...profilarrNote(adapters)
                ],
                args: {
                    id: now.id,
                    state: stateOf(now),
                    name: f.name,
                    includeCustomFormatWhenRenaming: f.includeCustomFormatWhenRenaming,
                    specifications: f.conditions,
                    was: { name: now.name, includeCustomFormatWhenRenaming: wasRenaming, specifications: before }
                }
            };
        },

        async apply(plan, _args, adapter) {
            const bound = plan.args as { id: number; state: string; name: string; includeCustomFormatWhenRenaming: boolean; specifications: Condition[] };
            // The format as it is now, sent back with its conditions replaced: a change made since the preview must not be overwritten.
            const now = (await adapter.listCustomFormats()).find(e => e.id === bound.id);
            if (now === undefined || stateOf(now) !== bound.state) {
                throw new ServiceError('NotFound', adapter.id, `custom format ${bound.id} changed or was removed since the preview`, {
                    remedy: 'Run update_custom_format again to preview against the format as it is now.'
                });
            }
            await adapter.updateCustomFormat({
                ...now,
                name: bound.name,
                includeCustomFormatWhenRenaming: bound.includeCustomFormatWhenRenaming,
                specifications: bound.specifications.map(apiCondition)
            });
            return { id: bound.id, name: fenceText(bound.name, { service: adapter.id, field: 'format' }), conditions: bound.specifications.length };
        }
    });
}
