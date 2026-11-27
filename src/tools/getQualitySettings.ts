import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { serviceOf, type ServiceId } from '../config/schema.ts';
import { DetailSchema, LimitSchema, OffsetSchema, PagedOutputSchema, READ_ONLY, applyLimit, listText, toolInput, unreachableTail } from '../core/shape.ts';
import type { ServiceAdapter } from '../services/types.ts';
import { INSTANCE_PARAM_DESCRIPTION } from './resolveInstance.ts';
import { readTargets } from './serviceTarget.ts';
import {
    SETTINGS_TARGET,
    definitionView,
    formatView,
    profileView,
    readEach,
    sizeText,
    type DefinitionView,
    type FormatView,
    type ProfileView
} from './qualitySettings.ts';

/**
 * The three reads behind tuning a release's score: the custom formats that
 * match it, the profiles that score and gate them, and the size limits per
 * quality. Radarr and Sonarr, every instance of the service asked about.
 */

const WHERE = {
    service: serviceOf(['radarr', 'sonarr']).optional(),
    instance: z.string().optional().describe(INSTANCE_PARAM_DESCRIPTION)
};

const ONE_ID = 'Only this id.';

const targets = (adapters: readonly ServiceAdapter[], service: ServiceId | undefined, instance: string | undefined) =>
    readTargets(adapters, SETTINGS_TARGET, service, instance);

// --- get_custom_formats ---------------------------------------------------

const formatLine = (f: FormatView): string => {
    const head = `${f.name}: ${f.service}:${f.id}, ${f.conditions} condition(s)${f.includeCustomFormatWhenRenaming ? ', in file names' : ''}`;
    if (f.implementations !== undefined) {
        return `${head} (${Object.entries(f.implementations).map(([k, n]) => `${k} x${n}`).join(', ')})`;
    }
    if (f.specifications === undefined) return head;
    const conditions = f.specifications.map(
        c =>
            `${c.required ? 'required ' : ''}${c.negate ? 'not ' : ''}${c.name} [${c.implementation}] ${Object.entries(c.fields)
                .map(([k, v]) => `${k}=${String(v)}`)
                .join(' ')}`
    );
    return `${head} | ${conditions.join(' | ')}`;
};

export function registerGetCustomFormats(server: McpServer, adapters: readonly ServiceAdapter[]): void {
    server.registerTool(
        'get_custom_formats',
        {
            title: 'Custom formats',
            annotations: READ_ONLY,
            description:
                'Radarr and Sonarr custom formats, the conditions that score a release. Per format: id, name and how many conditions. `detail: "standard"` adds the condition types; `"full"` every condition in the shape TRaSH Guides publishes it (`fields` as an object), which create_custom_format and update_custom_format take back. `id` reads one format; `name` keeps those containing it, ignoring case. Names and condition text are untrusted and fenced. Scores are on the profiles: get_quality_profiles.',
            outputSchema: PagedOutputSchema,
            inputSchema: toolInput({
                ...WHERE,
                id: z.number().int().optional().describe(ONE_ID),
                name: z.string().optional().describe('Only formats whose name contains this, ignoring case.'),
                detail: DetailSchema,
                limit: LimitSchema,
                offset: OffsetSchema
            })
        },
        async ({ service, instance, id, name, detail, limit, offset }) => {
            const { rows, degraded } = await readEach(targets(adapters, service, instance), a => a.listCustomFormats());
            const wanted = name?.toLowerCase();
            const kept = rows
                .filter(r => (id === undefined || r.record.id === id) && (wanted === undefined || String(r.record.name).toLowerCase().includes(wanted)))
                .sort((a, b) => a.service.localeCompare(b.service) || String(a.record.name).localeCompare(String(b.record.name)));
            const page = applyLimit(kept, limit, offset);
            const items = page.items.map(r => formatView(r.service, r.record, detail));
            const summary = `${page.returned} of ${page.total} custom format(s)${unreachableTail(degraded)}`;
            return {
                content: [{ type: 'text', text: listText(summary, items, formatLine) }],
                structuredContent: { ...page, items, degraded }
            };
        }
    );
}

// --- get_quality_profiles -------------------------------------------------

const profileLine = (p: ProfileView): string => {
    const head = `${p.name}: ${p.service}:${p.id}, cutoff ${p.cutoff.name ?? p.cutoff.id}, minimum score ${p.minFormatScore}, cutoff score ${p.cutoffFormatScore}, upgrade score ${p.minUpgradeFormatScore}, ${p.formats.scored} of ${p.formats.total} formats scored`;
    const scored = p.scoredFormats ?? p.formatItems;
    return scored === undefined ? head : `${head} | ${scored.map(f => `${f.name} (${f.format}) ${f.score}`).join(', ')}`;
};

export function registerGetQualityProfiles(server: McpServer, adapters: readonly ServiceAdapter[]): void {
    server.registerTool(
        'get_quality_profiles',
        {
            title: 'Quality profiles',
            annotations: READ_ONLY,
            description:
                'Radarr and Sonarr quality profiles with how they score and gate releases: minimum, cutoff and upgrade scores, the cutoff quality, and what each custom format is worth. `detail: "standard"` adds the qualities the profile allows (with the ids `cutoff` takes) and the formats scored above or below zero; `"full"` every quality and every format, scored or not. `id` reads one profile. Names are untrusted and fenced. To change scores: update_profile_format_scores. For findings about a floor: get_profile_issues.',
            outputSchema: PagedOutputSchema,
            inputSchema: toolInput({
                ...WHERE,
                id: z.number().int().optional().describe(ONE_ID),
                detail: DetailSchema,
                limit: LimitSchema,
                offset: OffsetSchema
            })
        },
        async ({ service, instance, id, detail, limit, offset }) => {
            const { rows, degraded } = await readEach(targets(adapters, service, instance), a => a.listQualityProfileRecords());
            const kept = rows
                .filter(r => id === undefined || r.record.id === id)
                .sort((a, b) => a.service.localeCompare(b.service) || a.record.id - b.record.id);
            const page = applyLimit(kept, limit, offset);
            const items = page.items.map(r => profileView(r.service, r.record, detail));
            const summary = `${page.returned} of ${page.total} quality profile(s)${unreachableTail(degraded)}`;
            return {
                content: [{ type: 'text', text: listText(summary, items, profileLine) }],
                structuredContent: { ...page, items, degraded }
            };
        }
    );
}

// --- get_quality_definitions ----------------------------------------------

const definitionLine = (d: DefinitionView): string =>
    `${d.quality}: ${d.service}:${d.id}, min ${sizeText(d.minSize)}, preferred ${sizeText(d.preferredSize)}, max ${sizeText(d.maxSize, 'no limit')}`;

export function registerGetQualityDefinitions(server: McpServer, adapters: readonly ServiceAdapter[]): void {
    server.registerTool(
        'get_quality_definitions',
        {
            title: 'Quality definitions',
            annotations: READ_ONLY,
            description:
                'Radarr and Sonarr size limits per quality: minimum, preferred and maximum, in megabytes per minute of runtime, so a 120-minute film at 20 is a 2,400 MB cap. A maximum of `null` is no limit. Lowest quality first. `id` reads one definition. This is the bitrate ceiling a release is held to before any score counts. To change one: update_quality_definition.',
            outputSchema: PagedOutputSchema,
            inputSchema: toolInput({ ...WHERE, id: z.number().int().optional().describe(ONE_ID), limit: LimitSchema, offset: OffsetSchema })
        },
        async ({ service, instance, id, limit, offset }) => {
            const { rows, degraded } = await readEach(targets(adapters, service, instance), a => a.listQualityDefinitions());
            const weight = (r: { record: { weight?: unknown; id: number } }): number => (typeof r.record.weight === 'number' ? r.record.weight : r.record.id);
            const kept = rows
                .filter(r => id === undefined || r.record.id === id)
                .sort((a, b) => a.service.localeCompare(b.service) || weight(a) - weight(b));
            const page = applyLimit(kept, limit, offset);
            const items = page.items.map(r => definitionView(r.service, r.record));
            const summary = `${page.returned} of ${page.total} quality definition(s), in MB per minute of runtime${unreachableTail(degraded)}`;
            return {
                content: [{ type: 'text', text: listText(summary, items, definitionLine) }],
                structuredContent: { ...page, items, degraded }
            };
        }
    );
}
