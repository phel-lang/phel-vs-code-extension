export interface OpResult {
    /** Concatenated `value` frames (eval results). */
    values: string[];
    /** Concatenated `out` frames (stdout from the evaluated code). */
    out: string;
    /** Concatenated `err` frames plus any `ex` / error-status detail. */
    err: string;
    /** Union of every `status` token seen across the response frames. */
    status: string[];
}

/** True when the server reported an error status or wrote anything to `err`. */
export function isErrorResult(result: OpResult): boolean {
    return (
        result.status.includes('error') ||
        result.status.includes('eval-error') ||
        result.err.trim() !== ''
    );
}

export function sourceInNamespace(code: string, ns?: string): string {
    return ns ? `(in-ns "${ns}")\n${code}` : code;
}
