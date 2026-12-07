import { type BencodeValue } from './bencode';
import type { PhelNreplConnection } from './phelNreplClient';
import { sourceInNamespace } from './phelNreplResult';

const START = 'phel-inspect-start';
const PAGE = 'phel-inspect-page';
const RELEASE = 'phel-inspect-release';
const PAGE_SIZE = 16;

interface InspectionNode {
    handle: string;
    label: string;
    kind: string;
    preview: string;
    expandable: boolean;
    truncated: boolean;
}

interface InspectionPage {
    children: InspectionNode[];
    nextOffset: number;
    truncated: boolean;
}

export class InspectionUnavailable extends Error {}

export interface Inspection {
    root: InspectionNode;
    output: string;
    outputTruncated: boolean;
    page(handle: string, offset: number): Promise<InspectionPage>;
    release(): Promise<void>;
}

function fields(value: BencodeValue | undefined): Record<string, BencodeValue> {
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Invalid response from the nREPL inspector.');
    }
    return value;
}

function readNode(value: BencodeValue | undefined): InspectionNode {
    const {
        handle,
        kind,
        preview,
        label,
        expandable,
        reference,
        truncated,
        'preview-truncated': previewTruncated,
    } = fields(value);
    if (typeof handle !== 'string' || typeof kind !== 'string' || typeof preview !== 'string') {
        throw new Error('Invalid value from the nREPL inspector.');
    }
    return {
        handle,
        kind,
        preview,
        label: typeof label === 'string' ? label : '',
        expandable: expandable === 1 && reference !== 1,
        truncated: truncated === 1 || previewTruncated === 1,
    };
}

export async function startInspection(
    conn: PhelNreplConnection,
    source: string,
    namespace?: string
): Promise<Inspection | undefined> {
    const { ops } = await conn.requestFields({ op: 'describe' });
    if (
        typeof ops !== 'object' ||
        Array.isArray(ops) ||
        ![START, PAGE, RELEASE].every((op) => Object.hasOwn(ops, op))
    ) {
        return undefined;
    }

    const response = await conn
        .requestFields(
            { op: START, code: sourceInNamespace(source, namespace) },
            { closeOnTimeout: true }
        )
        .catch((error) => expiredInspection(conn, error));
    const inspection = response['inspection'];
    if (typeof inspection !== 'string') {
        throw new Error('The nREPL inspector did not return a handle.');
    }
    const release = async (): Promise<void> => {
        await conn.requestFields({ op: RELEASE, inspection });
    };

    let root: InspectionNode;
    try {
        root = readNode(response['root']);
    } catch (error) {
        await release().catch(() => undefined);
        throw error;
    }
    return {
        root,
        output: typeof response['out'] === 'string' ? response['out'] : '',
        outputTruncated: response['output-truncated'] === 1,
        release,
        async page(handle, offset) {
            const response = await conn
                .requestFields({
                    op: PAGE,
                    inspection,
                    handle,
                    offset,
                    limit: PAGE_SIZE,
                })
                .catch((error) => expiredInspection(conn, error));
            const children = response['children'];
            const nextOffset = response['next-offset'];
            if (
                response['inspection'] !== inspection ||
                response['handle'] !== handle ||
                !Array.isArray(children) ||
                !Number.isInteger(nextOffset) ||
                typeof nextOffset !== 'number' ||
                (nextOffset !== -1 && nextOffset <= offset)
            ) {
                throw new Error('Invalid page from the nREPL inspector.');
            }
            return {
                children: children.map(readNode),
                nextOffset,
                truncated: response['truncated'] === 1,
            };
        },
    };
}

async function expiredInspection(conn: PhelNreplConnection, error: unknown): Promise<never> {
    if (error instanceof Error) {
        if (error.message === 'Inspection requires a live session.') {
            await conn.invalidateSession();
            throw new InspectionUnavailable(error.message);
        }
        if (error.message.startsWith('Unknown or released inspection')) {
            throw new InspectionUnavailable(error.message);
        }
    }
    throw error;
}
