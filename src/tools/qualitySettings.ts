import { createHash } from 'node:crypto';
import * as z from 'zod/v4';
import { fenceText, unfence } from '../core/fence.ts';
import { logger } from '../core/logger.ts';
import type { DetailLevel } from '../core/shape.ts';
import {
    hasProfileFix,
    hasQualitySettings,
    type ArrCustomFormatDraft,
    type ArrCustomFormatRecord,
    type ArrFormatSchemaEntry,
    type ArrConditionRecord,
    type ArrQualityDefinitionRecord,
    type ArrQualityProfileRecord,
    type ProfileFixCapable,
    type QualitySettingsCapable,
    type ServiceAdapter
} from '../services/types.ts';
import { serviceTarget } from './serviceTarget.ts';

/**
 * What the custom format, quality profile and quality definition tools share:
 * the target they act on, how a record is shown to a model, and how a model's
 * custom format (TRaSH Guides JSON) becomes the body the *arr takes.
 *
 * Radarr and Sonarr only. Their endpoints and validation rules match; Lidarr
 * and Whisparr were not asked for and are not read here.
 */

export const SETTINGS_TARGET = serviceTarget({
    services: ['radarr', 'sonarr'],
    can: (a): a is ServiceAdapter & QualitySettingsCapable & ProfileFixCapable => hasQualitySettings(a) && hasProfileFix(a),
    cannot: 'has no custom formats or quality settings arr-mcp can read',
    hint: 'Lidarr and Whisparr are not covered.'
});

/** Free text an *arr returns, fenced: a custom format's name and conditions are text somebody pasted in. */
const fence = (service: string, field: string, value: unknown): string =>
    typeof value === 'string' ? fenceText(value, { service, field }) : '';

const num = (value: unknown, fallback = 0): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** A stable hash of a whole record: what a preview rests on, so apply can tell the arr's copy has moved. */
export function stateOf(record: unknown): string {
    const canon = (v: unknown): string => {
        if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
        if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
        const entries = Object.entries(v as Record<string, unknown>)
            .filter(([, x]) => x !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canon(x)}`).join(',')}}`;
    };
    return createHash('sha256').update(canon(record)).digest('hex').slice(0, 16);
}

// --- Quality profiles -----------------------------------------------------

type RawQuality = { id?: number; name?: string | null };
type RawQualityItem = { id?: number; name?: string | null; quality?: RawQuality | null; items?: RawQualityItem[] | null; allowed?: boolean };
type RawFormatItem = { format?: number; name?: string | null; score?: number };

/** A quality, or a group of them, a profile lists: `id` is what `cutoff` names. */
type QualityOption = { id: number; name: string; allowed: boolean; members?: string[] };
type ScoredFormat = { format: number; name: string; score: number };

export type ProfileView = {
    service: string;
    id: number;
    name: string;
    upgradeAllowed: boolean;
    cutoff: { id: number; name?: string };
    minFormatScore: number;
    cutoffFormatScore: number;
    minUpgradeFormatScore: number;
    language?: string;
    /** How many custom formats the profile lists, and how many of them carry a score other than zero. */
    formats: { total: number; scored: number };
    /** `standard`: the qualities it allows. `full`: every quality and group, allowed or not. */
    qualities?: QualityOption[];
    /** `standard`: the formats with a score other than zero. */
    scoredFormats?: ScoredFormat[];
    /** `full`: every format the profile lists, scored or not. */
    formatItems?: ScoredFormat[];
};

/** Each top-level quality or group, in the order the profile keeps (lowest first). */
export function qualityOptions(record: ArrQualityProfileRecord): QualityOption[] {
    return list<RawQualityItem>(record['items']).flatMap(item => {
        if (item.quality != null) {
            return [{ id: num(item.quality.id), name: item.quality.name ?? '', allowed: item.allowed === true }];
        }
        return [
            {
                id: num(item.id),
                name: item.name ?? '',
                allowed: item.allowed === true,
                members: list<RawQualityItem>(item.items).map(m => m.quality?.name ?? '')
            }
        ];
    });
}

export function formatItemsOf(record: ArrQualityProfileRecord): ScoredFormat[] {
    return list<RawFormatItem>(record['formatItems']).map(f => ({ format: num(f.format), name: f.name ?? '', score: num(f.score) }));
}

const byScore = (a: ScoredFormat, b: ScoredFormat): number => b.score - a.score || a.name.localeCompare(b.name);

export function profileView(service: string, record: ArrQualityProfileRecord, detail: DetailLevel): ProfileView {
    const options = qualityOptions(record);
    const cutoffId = num(record['cutoff']);
    const cutoffName = options.find(o => o.id === cutoffId)?.name;
    const items = formatItemsOf(record);
    const language = (record['language'] as { name?: unknown } | undefined)?.name;
    const fenceItem = (f: ScoredFormat): ScoredFormat => ({ ...f, name: fence(service, 'format', f.name) });
    const quality = (o: QualityOption): QualityOption => ({
        ...o,
        name: fence(service, 'quality', o.name),
        ...(o.members === undefined ? {} : { members: o.members.map(m => fence(service, 'quality', m)) })
    });

    return {
        service,
        id: record.id,
        name: fence(service, 'profile', record.name),
        upgradeAllowed: record['upgradeAllowed'] === true,
        cutoff: { id: cutoffId, ...(cutoffName === undefined ? {} : { name: fence(service, 'quality', cutoffName) }) },
        minFormatScore: num(record.minFormatScore),
        cutoffFormatScore: num(record['cutoffFormatScore']),
        minUpgradeFormatScore: num(record['minUpgradeFormatScore']),
        ...(typeof language === 'string' ? { language: fence(service, 'language', language) } : {}),
        formats: { total: items.length, scored: items.filter(f => f.score !== 0).length },
        ...(detail === 'minimal' ? {} : { qualities: options.filter(o => detail === 'full' || o.allowed).map(quality) }),
        ...(detail === 'standard' ? { scoredFormats: items.filter(f => f.score !== 0).sort(byScore).map(fenceItem) } : {}),
        ...(detail === 'full' ? { formatItems: [...items].sort(byScore).map(fenceItem) } : {})
    };
}

// --- Custom formats -------------------------------------------------------

/** A condition in the shape TRaSH Guides publishes it, and the shape a read returns: `fields` as a plain object. */
export type Condition = {
    name: string;
    implementation: string;
    negate: boolean;
    required: boolean;
    fields: Record<string, string | number | boolean>;
};

export type FormatView = {
    service: string;
    id: number;
    name: string;
    includeCustomFormatWhenRenaming: boolean;
    conditions: number;
    /** `standard`: the condition types it uses, with how many of each. */
    implementations?: Record<string, number>;
    /** `full`: every condition. */
    specifications?: Condition[];
};

const SCALAR = (v: unknown): v is string | number | boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/** One condition as the *arr sent it, in the published shape. A field with no scalar value is left out. */
function conditionOf(spec: ArrConditionRecord): Condition {
    const fields: Condition['fields'] = {};
    for (const f of list<{ name?: unknown; value?: unknown }>(spec.fields)) {
        if (typeof f.name === 'string' && SCALAR(f.value)) fields[f.name] = f.value;
    }
    return { name: spec.name ?? '', implementation: spec.implementation ?? '', negate: spec.negate === true, required: spec.required === true, fields };
}

export const conditionsOf = (record: ArrCustomFormatRecord): Condition[] => list<ArrConditionRecord>(record.specifications).map(conditionOf);

export function formatView(service: string, record: ArrCustomFormatRecord, detail: DetailLevel): FormatView {
    const conditions = conditionsOf(record);
    const counts: Record<string, number> = {};
    for (const c of conditions) counts[c.implementation] = (counts[c.implementation] ?? 0) + 1;

    return {
        service,
        id: record.id,
        name: fence(service, 'format', record.name),
        includeCustomFormatWhenRenaming: record['includeCustomFormatWhenRenaming'] === true,
        conditions: conditions.length,
        ...(detail === 'standard' ? { implementations: counts } : {}),
        ...(detail === 'full'
            ? {
                  specifications: conditions.map(c => ({
                      ...c,
                      name: fence(service, 'condition', c.name),
                      fields: Object.fromEntries(Object.entries(c.fields).map(([k, v]) => [k, typeof v === 'string' ? fence(service, k, v) : v]))
                  }))
              }
            : {})
    };
}

// --- A custom format as a model supplies it -------------------------------

const ConditionInput = z.strictObject({
    name: z.string().min(1).describe('What the condition is called, as in the guide.'),
    implementation: z.string().min(1).describe('The condition type, e.g. ReleaseTitleSpecification. Checked against the instance\'s own list.'),
    negate: z.boolean().default(false),
    required: z.boolean().default(false),
    fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).describe('The condition\'s settings as an object, e.g. `{ "value": "regex" }`. Checked against the fields the type reads.')
});

/** The custom format's own keys. Any `trash_*` key a guide adds rides along and is ignored. */
const OWN_KEYS = new Set(['name', 'includeCustomFormatWhenRenaming', 'specifications']);

export const CustomFormatInput = z
    .looseObject({
        name: z.string().min(1),
        includeCustomFormatWhenRenaming: z.boolean().default(false),
        specifications: z.array(ConditionInput).min(1)
    })
    .describe('The custom format as TRaSH Guides publishes it: `name`, `includeCustomFormatWhenRenaming`, `specifications` (each with `name`, `implementation`, `negate`, `required` and `fields` as an object). Keys starting `trash_` are accepted and ignored.');

type CustomFormatArg = z.infer<typeof CustomFormatInput>;

/** Marks text a read returned after cutting it, which must never be written back as if it were whole. */
const TRUNCATED = '…[truncated]';

/** A string a model copied out of a read still wears the read's fence: take it off, and refuse one that was cut short. */
function plain(value: string, where: string): string {
    const text = unfence(value);
    if (text.includes(TRUNCATED)) {
        throw new Error(`${where} ends in "${TRUNCATED}": it was cut short by a read and would be written back incomplete. Get the whole value from the guide or the arr's own screen.`);
    }
    return text;
}

/** The custom format as plain values, with the fence a read put on its text taken off and the guide's own keys set aside. */
export function plainFormat(input: CustomFormatArg): { name: string; includeCustomFormatWhenRenaming: boolean; conditions: Condition[]; ignored: string[] } {
    const stray = Object.keys(input).filter(k => !OWN_KEYS.has(k) && !k.startsWith('trash_'));
    if (stray.length > 0) {
        throw new Error(
            `Unknown key(s) in the custom format: ${stray.join(', ')}. Only name, includeCustomFormatWhenRenaming and specifications belong there; a guide's own keys start with \`trash_\` and are ignored. They were refused rather than dropped, because a misspelled one would otherwise change nothing without saying so.`
        );
    }
    const name = plain(input.name, 'name').trim();
    if (name === '') throw new Error('The custom format needs a name.');

    return {
        name,
        includeCustomFormatWhenRenaming: input.includeCustomFormatWhenRenaming,
        conditions: input.specifications.map((s, i) => {
            const where = `condition ${i + 1} ("${s.name}")`;
            const fields: Condition['fields'] = {};
            for (const [k, v] of Object.entries(s.fields)) fields[k] = typeof v === 'string' ? plain(v, `${where}, field ${k}`) : v;
            const cname = plain(s.name, `${where} name`).trim();
            if (cname === '') throw new Error(`Condition ${i + 1} needs a name; the arr refuses a blank one.`);
            return { name: cname, implementation: s.implementation, negate: s.negate, required: s.required, fields };
        }),
        ignored: Object.keys(input).filter(k => k.startsWith('trash_')).sort()
    };
}

/**
 * Refuses a condition type, or a field, the instance does not list. The arr
 * reads a condition's fields by name and leaves any it does not know at their
 * defaults without a word, so `exceptlanguage` for `exceptLanguage` would be
 * saved and quietly mean the opposite of what the guide says.
 */
export function checkAgainstSchema(conditions: readonly Condition[], schema: readonly ArrFormatSchemaEntry[]): void {
    const known = new Map(schema.map(s => [s.implementation, s.fields]));
    if (known.size === 0) {
        throw new Error('The instance listed no condition types at /customformat/schema, so these conditions cannot be checked and nothing was changed.');
    }
    for (const c of conditions) {
        const fields = known.get(c.implementation);
        if (fields === undefined) {
            throw new Error(`Condition "${c.name}" has the type ${c.implementation}, which this instance does not offer. It offers: ${[...known.keys()].join(', ')}.`);
        }
        const unknown = Object.keys(c.fields).filter(k => !fields.includes(k));
        if (unknown.length > 0) {
            throw new Error(`Condition "${c.name}" (${c.implementation}) has no field ${unknown.join(', ')}. It reads: ${fields.join(', ') || 'none'}. The arr would ignore an unknown field and save the default.`);
        }
    }
}

/** A condition as the *arr takes it: `fields` as its list of `{ name, value }`. */
export const apiCondition = (c: Condition): ArrConditionRecord => ({
    name: c.name,
    implementation: c.implementation,
    negate: c.negate,
    required: c.required,
    fields: Object.entries(c.fields).map(([name, value]) => ({ name, value }))
});

/** The format as the *arr takes a new one. */
export const apiDraft = (f: { name: string; includeCustomFormatWhenRenaming: boolean; conditions: readonly Condition[] }): ArrCustomFormatDraft => ({
    name: f.name,
    includeCustomFormatWhenRenaming: f.includeCustomFormatWhenRenaming,
    specifications: f.conditions.map(apiCondition)
});

const shown = (service: string, field: string, v: string | number | boolean | undefined): string =>
    v === undefined ? 'none' : typeof v === 'string' ? fenceText(v, { service, field }) : String(v);

/**
 * What changes between two versions of a format's conditions, one line each.
 * Conditions are matched by name, in order for repeated names.
 */
export function conditionChanges(service: string, before: readonly Condition[], after: readonly Condition[]): string[] {
    const lines: string[] = [];
    const left = [...before];
    for (const next of after) {
        const at = left.findIndex(c => c.name === next.name);
        if (at === -1) {
            lines.push(`Adds the condition ${shown(service, 'condition', next.name)} (${next.implementation}${next.negate ? ', negated' : ''}${next.required ? ', required' : ''}).`);
            continue;
        }
        const was = left.splice(at, 1)[0] as Condition;
        const tag = shown(service, 'condition', next.name);
        if (was.implementation !== next.implementation) lines.push(`Condition ${tag}: type ${was.implementation} → ${next.implementation}.`);
        if (was.negate !== next.negate) lines.push(`Condition ${tag}: negate ${String(was.negate)} → ${String(next.negate)}.`);
        if (was.required !== next.required) lines.push(`Condition ${tag}: required ${String(was.required)} → ${String(next.required)}.`);
        for (const key of [...new Set([...Object.keys(was.fields), ...Object.keys(next.fields)])].sort()) {
            if (was.fields[key] !== next.fields[key]) {
                lines.push(`Condition ${tag}: ${key} ${shown(service, key, was.fields[key])} → ${shown(service, key, next.fields[key])}.`);
            }
        }
    }
    for (const gone of left) lines.push(`Removes the condition ${shown(service, 'condition', gone.name)} (${gone.implementation}).`);
    return lines;
}

// --- Quality definitions --------------------------------------------------

export type DefinitionView = {
    service: string;
    id: number;
    quality: string;
    title?: string;
    minSize: number | null;
    preferredSize: number | null;
    maxSize: number | null;
};

const sizeOf = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function definitionView(service: string, record: ArrQualityDefinitionRecord): DefinitionView {
    const quality = (record['quality'] as RawQuality | undefined)?.name;
    const title = typeof record.title === 'string' && record.title !== '' && record.title !== quality ? fence(service, 'title', record.title) : undefined;
    return {
        service,
        id: record.id,
        quality: fence(service, 'quality', quality ?? record.title ?? ''),
        ...(title === undefined ? {} : { title }),
        minSize: sizeOf(record.minSize),
        preferredSize: sizeOf(record.preferredSize),
        maxSize: sizeOf(record.maxSize)
    };
}

/** What a size reads as in a preview: `null` is no limit on a maximum, and unset on the others. */
export const sizeText = (v: number | null | undefined, unlimited = 'unset'): string => (v === null || v === undefined ? unlimited : `${v}`);

/**
 * A line for a preview when a Profilarr is configured. Profilarr keeps
 * profiles and custom formats of its own and syncs them into an instance, so
 * a change made here can be put back by its next run. Whether *this* instance
 * is one it syncs is not read: that takes two more calls and `fix_profile`
 * already says so when it matters, so this only says it may.
 */
export const profilarrNote = (adapters: readonly ServiceAdapter[]): string[] =>
    adapters.some(a => a.type === 'profilarr')
        ? ['Profilarr is configured here. If it syncs this instance, its next sync can put the old values back: make the change in Profilarr instead.']
        : [];

// --- Reads over several instances -----------------------------------------

/**
 * One read per instance, each settled on its own: an instance that is down is
 * named in `degraded` and the others still answer, since a short list from an
 * outage reads exactly like a short list.
 */
export async function readEach<A extends ServiceAdapter, T>(
    adapters: readonly A[],
    read: (adapter: A) => Promise<T[]>
): Promise<{ rows: { service: string; record: T }[]; degraded: string[] }> {
    const degraded: string[] = [];
    const rows: { service: string; record: T }[] = [];
    await Promise.all(
        adapters.map(async adapter => {
            try {
                for (const record of await read(adapter)) rows.push({ service: adapter.id, record });
            } catch (err) {
                logger.warn({ service: adapter.id, err }, 'quality settings read failed; degrading');
                degraded.push(adapter.id);
            }
        })
    );
    return { rows, degraded: degraded.sort() };
}
