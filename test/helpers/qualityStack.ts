import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import type * as z from 'zod/v4';
import type { KeyedServiceConfig } from '../../src/config/schema.ts';
import { WriteAudit } from '../../src/core/audit.ts';
import { ConfirmTokens } from '../../src/core/confirm.ts';
import { permissionSourceFrom } from '../../src/core/permissions.ts';
import { RadarrAdapter } from '../../src/services/radarr.ts';
import { SonarrAdapter } from '../../src/services/sonarr.ts';
import type { ServiceAdapter } from '../../src/services/types.ts';
import { registerCreateCustomFormat, registerUpdateCustomFormat } from '../../src/tools/customFormats.ts';
import { registerGetCustomFormats, registerGetQualityDefinitions, registerGetQualityProfiles } from '../../src/tools/getQualitySettings.ts';
import type { LibraryLoader } from '../../src/tools/library.ts';
import { registerUpdateProfileFormatScores } from '../../src/tools/updateProfileFormatScores.ts';
import { registerUpdateQualityDefinition } from '../../src/tools/updateQualityDefinition.ts';
import type { WriteToolResult } from '../../src/tools/write.ts';
import { instancesOf } from './instances.ts';
import { jsonResponse } from './serve.ts';

/**
 * A fake Radarr or Sonarr for the custom format, quality profile and quality
 * definition tools, and the harness that registers all seven on a fake server.
 *
 * What is recorded and what is not. The quality profiles come from real
 * captures (test/fixtures/radarr/qualityprofile-detail.json, a throwaway copy
 * of a profile read from Radarr 6.4.4, and test/fixtures/sonarr/qualityprofile.json).
 * Custom formats, quality definitions and the condition schema have NO capture:
 * they are built here from the OpenAPI shapes in specs/radarr.json and
 * specs/sonarr.json and from the upstream controllers (Radarr 401f1af, Sonarr
 * 03f822c, develop, 2026-11-27). A test that passes on them proves this code's
 * handling of those shapes, not that a running instance answers that way; the
 * rows in docs/writes.md say so.
 */

export const fixture = <T>(service: 'radarr' | 'sonarr', name: string): T =>
    JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures', service, name), 'utf8')) as T;

export type Rec = Record<string, unknown> & { id: number };
export type Call = { method: string; path: string; body: unknown };
export type ArrData = { formats: Rec[]; profiles: Rec[]; definitions: Rec[]; schema: unknown[] };

const field = (name: string) => ({ order: 0, name, label: name, type: 'textbox', advanced: false });

/** The condition types and the fields each reads, as `/customformat/schema` lists them. */
export const SCHEMA = [
    { implementation: 'ReleaseTitleSpecification', implementationName: 'Release Title', fields: [field('value')] },
    { implementation: 'LanguageSpecification', implementationName: 'Language', fields: [field('value'), field('exceptLanguage')] },
    { implementation: 'SourceSpecification', implementationName: 'Source', fields: [field('value')] },
    { implementation: 'ResolutionSpecification', implementationName: 'Resolution', fields: [field('value')] },
    { implementation: 'SizeSpecification', implementationName: 'Size', fields: [field('min'), field('max')] }
];

/** One condition as the arr sends it: the extras (id, implementationName, infoLink, presets) are what a write must not need. */
export const spec = (name: string, implementation: string, fields: Record<string, unknown>, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 0,
    name,
    implementation,
    implementationName: implementation.replace('Specification', ''),
    infoLink: 'https://wiki.servarr.com/radarr/settings#custom-formats-2',
    negate: false,
    required: false,
    fields: Object.entries(fields).map(([k, value], order) => ({ order, name: k, label: k, value, type: 'textbox', advanced: false })),
    presets: [],
    ...over
});

/** A custom format as the arr lists it. */
export const format = (id: number, name: string, specifications: Record<string, unknown>[], over: Record<string, unknown> = {}): Rec => ({
    id,
    name,
    includeCustomFormatWhenRenaming: false,
    specifications,
    ...over
});

export const HDR10_PLUS = format(7, 'HDR10+', [spec('HDR10Plus', 'ReleaseTitleSpecification', { value: '\\bHDR10(\\+|P(lus)?)\\b' }, { required: true })]);
export const NO_DUTCH = format(
    8,
    'Not Dutch',
    [spec('Dutch', 'LanguageSpecification', { value: 7, exceptLanguage: false }, { negate: true }), spec('Any x265', 'ReleaseTitleSpecification', { value: 'x265' })],
    { includeCustomFormatWhenRenaming: true }
);

/** A quality definition as the arr lists it. Sizes are MB per minute of runtime. */
export const definition = (id: number, name: string, weight: number, min: number | null, preferred: number | null, max: number | null): Rec => ({
    id,
    quality: { id, name, source: 'bluray', resolution: 2160 },
    title: name,
    weight,
    minSize: min,
    preferredSize: preferred,
    maxSize: max
});

export const DEFINITIONS = [
    definition(1, 'WEBDL-1080p', 10, 5, 90, 130),
    definition(2, 'Bluray-1080p', 11, 8, 150, 200),
    definition(3, 'Remux-2160p', 12, 70, 300, null)
];

export type FakeArr = ReturnType<typeof fakeArr>;

/** An in-memory instance. It answers like the controllers do: 201 on a create, 202 on a PUT by id, the whole list after a bulk update. */
export function fakeArr(initial: Partial<ArrData> = {}) {
    const data: ArrData = {
        formats: structuredClone(initial.formats ?? []),
        profiles: structuredClone(initial.profiles ?? []),
        definitions: structuredClone(initial.definitions ?? []),
        schema: structuredClone(initial.schema ?? SCHEMA)
    };
    const calls: Call[] = [];
    /** Runs before a call is answered; a Response returned from it is the answer. */
    const hooks: { before?: (call: Call) => Response | undefined } = {};

    const replace = (list: Rec[], record: Rec): void => {
        const at = list.findIndex(r => r.id === record.id);
        if (at === -1) list.push(record);
        else list[at] = record;
    };

    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = init?.method ?? 'GET';
        const body: unknown = init?.body === undefined ? undefined : JSON.parse(String(init.body));
        const call: Call = { method, path: url.pathname, body };
        calls.push(call);
        const early = hooks.before?.(call);
        if (early !== undefined) return early;

        const { pathname: p } = url;
        const byId = /^\/api\/v3\/(customformat|qualityprofile)\/(\d+)$/.exec(p);

        if (method === 'GET' && p === '/api/v3/customformat') return jsonResponse(data.formats);
        if (method === 'GET' && p === '/api/v3/customformat/schema') return jsonResponse(data.schema);
        if (method === 'POST' && p === '/api/v3/customformat') {
            const created = { ...(body as Record<string, unknown>), id: Math.max(0, ...data.formats.map(f => f.id)) + 1 } as Rec;
            data.formats.push(created);
            return jsonResponse(created, 201);
        }
        if (method === 'PUT' && byId?.[1] === 'customformat') {
            replace(data.formats, body as Rec);
            return jsonResponse(body, 202);
        }
        if (method === 'GET' && p === '/api/v3/qualityprofile') return jsonResponse(data.profiles);
        if (method === 'GET' && byId?.[1] === 'qualityprofile') {
            const found = data.profiles.find(r => r.id === Number(byId[2]));
            return found === undefined ? jsonResponse({ message: 'NotFound' }, 404) : jsonResponse(found);
        }
        if (method === 'PUT' && byId?.[1] === 'qualityprofile') {
            replace(data.profiles, body as Rec);
            return jsonResponse(body, 202);
        }
        if (method === 'GET' && p === '/api/v3/qualitydefinition') return jsonResponse(data.definitions);
        if (method === 'PUT' && p === '/api/v3/qualitydefinition/update') {
            for (const record of body as Rec[]) replace(data.definitions, record);
            return jsonResponse(data.definitions);
        }
        return jsonResponse({ message: 'not found' }, 404);
    }) as unknown as typeof fetch;

    return {
        impl,
        data,
        calls,
        hooks,
        /** Every call that changes something. */
        writes: (): Call[] => calls.filter(c => c.method !== 'GET')
    };
}

const keyed = (port: number, safeWrite: boolean): KeyedServiceConfig => ({
    url: `http://192.0.2.10:${port}`,
    api_key: 'k',
    timeout_ms: 10_000,
    permissions: { safe_write: safeWrite, destructive: false }
});

type Registered = { config: { inputSchema: z.ZodObject; outputSchema?: z.ZodType }; handler: (args: Record<string, unknown>) => Promise<{ content: { type: 'text'; text: string }[]; structuredContent: unknown }> };

/** What a write tool answers with, and the text of it. */
export type WriteAnswer = { content: { type: 'text'; text: string }[]; structuredContent: WriteToolResult };

/**
 * Radarr and/or Sonarr on fake instances, with all seven tools registered
 * against them. A call goes through the tool's own input schema (so defaults
 * and strictness apply) and its structured answer through the declared output
 * schema, as the SDK does.
 */
export function stack(arrs: { radarr?: FakeArr; sonarr?: FakeArr }, opts: { safeWrite?: boolean; extra?: ServiceAdapter[] } = {}) {
    const safeWrite = opts.safeWrite ?? true;
    const radarrConfig = keyed(7878, safeWrite);
    const sonarrConfig = keyed(8989, safeWrite);
    const adapters: ServiceAdapter[] = [
        ...(arrs.radarr === undefined ? [] : [new RadarrAdapter(radarrConfig, arrs.radarr.impl)]),
        ...(arrs.sonarr === undefined ? [] : [new SonarrAdapter(sonarrConfig, arrs.sonarr.impl)]),
        ...(opts.extra ?? [])
    ];

    const tools = new Map<string, Registered>();
    const server = {
        registerTool(name: string, config: Registered['config'], handler: Registered['handler']) {
            tools.set(name, { config, handler });
        }
    };
    const audit = WriteAudit.ephemeral();
    const context = {
        permissions: permissionSourceFrom(
            instancesOf({ ...(arrs.radarr === undefined ? {} : { radarr: radarrConfig }), ...(arrs.sonarr === undefined ? {} : { sonarr: sonarrConfig }) })
        ),
        confirm: new ConfirmTokens(),
        audit,
        library: { invalidate: vi.fn() } as unknown as LibraryLoader
    };

    registerGetCustomFormats(server as never, adapters);
    registerGetQualityProfiles(server as never, adapters);
    registerGetQualityDefinitions(server as never, adapters);
    registerUpdateProfileFormatScores(server as never, context, adapters);
    registerCreateCustomFormat(server as never, context, adapters);
    registerUpdateCustomFormat(server as never, context, adapters);
    registerUpdateQualityDefinition(server as never, context, adapters);

    const call = async (name: string, args: Record<string, unknown>): Promise<{ content: { type: 'text'; text: string }[]; structuredContent: unknown }> => {
        const tool = tools.get(name);
        if (tool === undefined) throw new Error(`${name} is not registered`);
        const result = await tool.handler(tool.config.inputSchema.parse(args) as Record<string, unknown>);
        tool.config.outputSchema?.parse(result.structuredContent);
        return result;
    };

    return {
        tools,
        audit,
        call,
        /** A write tool's answer, typed. */
        write: (name: string, args: Record<string, unknown>) => call(name, args) as Promise<WriteAnswer>,
        /** Preview, then confirm with the token it returned: the whole handshake. */
        apply: async (name: string, args: Record<string, unknown>): Promise<{ preview: WriteToolResult; applied: WriteToolResult }> => {
            const first = (await call(name, args)) as WriteAnswer;
            const preview = first.structuredContent;
            const second = (await call(name, { ...args, confirm: preview.confirm_token })) as WriteAnswer;
            return { preview, applied: second.structuredContent };
        }
    };
}
