import type { ServiceHttp } from '../core/http.ts';
import type {
    ArrCustomFormatDraft,
    ArrCustomFormatRecord,
    ArrFormatSchemaEntry,
    ArrQualityDefinitionRecord,
    ArrQualityProfileRecord
} from './types.ts';

/**
 * The custom format, quality profile and quality definition endpoints, which
 * Radarr and Sonarr serve identically. Records travel whole in both
 * directions: a write sends back what the *arr sent with the changed fields
 * replaced, so a field this code has no name for is never dropped.
 *
 * Paths, methods and request bodies are the ones in the vendored
 * specs/radarr.json and specs/sonarr.json. What the specs leave out (the
 * schema endpoint's answer, which validation runs, what a bulk update answers)
 * was read from the upstream develop sources on 2026-11-27: Radarr 401f1af and
 * Sonarr 03f822c, the controllers under src/*.Api.V3/ for custom formats,
 * quality definitions and quality profiles. That is source, not an answer from
 * a running instance, and the instances in use may be older: none of the calls
 * here has a recorded response, so each is a row under "Not yet run against a
 * live service" in docs/writes.md.
 */

type RawSchemaField = { name?: string | null };
type RawSchema = { implementation?: string | null; fields?: RawSchemaField[] | null };

export function listArrQualityProfileRecords(http: ServiceHttp): Promise<ArrQualityProfileRecord[]> {
    return http.getArray<ArrQualityProfileRecord>(`${http.apiRoot}/qualityprofile`);
}

export function listArrCustomFormats(http: ServiceHttp): Promise<ArrCustomFormatRecord[]> {
    return http.getArray<ArrCustomFormatRecord>(`${http.apiRoot}/customformat`);
}

/** The condition types this instance offers, and which fields each reads. A field name the instance does not list is silently ignored by it, which is why the writes check against this. */
export async function readArrCustomFormatSchema(http: ServiceHttp): Promise<ArrFormatSchemaEntry[]> {
    const raw = await http.getArray<RawSchema>(`${http.apiRoot}/customformat/schema`);
    return raw
        .filter((s): s is RawSchema & { implementation: string } => typeof s.implementation === 'string')
        .map(s => ({
            implementation: s.implementation,
            fields: (s.fields ?? []).flatMap(f => (typeof f.name === 'string' ? [f.name] : []))
        }));
}

/** `POST /customformat`: answers with the created format, id included. */
export function createArrCustomFormat(http: ServiceHttp, draft: ArrCustomFormatDraft): Promise<ArrCustomFormatRecord> {
    return http.post<ArrCustomFormatRecord>(`${http.apiRoot}/customformat`, draft);
}

/** `PUT /customformat/{id}`: a full replacement, answered 202 with the format. */
export async function updateArrCustomFormat(http: ServiceHttp, record: ArrCustomFormatRecord): Promise<void> {
    await http.put(`${http.apiRoot}/customformat/${record.id}`, record, true);
}

export function listArrQualityDefinitions(http: ServiceHttp): Promise<ArrQualityDefinitionRecord[]> {
    return http.getArray<ArrQualityDefinitionRecord>(`${http.apiRoot}/qualitydefinition`);
}

/**
 * `PUT /qualitydefinition/update`: the bulk form, which is what the *arr's
 * own settings page saves with, and one request however many definitions
 * change. Only the changed definitions are sent.
 */
export async function updateArrQualityDefinitions(http: ServiceHttp, records: ArrQualityDefinitionRecord[]): Promise<void> {
    await http.put(`${http.apiRoot}/qualitydefinition/update`, records, true);
}
