// SQL validation error types for custom cleanup queries
export type SqlValidationError = 'empty' | 'too_long' | 'not_delete' | 'multiple_statements' | 'has_comments';

// Allowlisted cleanup tables to prevent accidental/malicious deletion of auth/system tables.
export const ALLOWED_CLEANUP_TABLES = new Set([
    'raw_mails', 'emails', 'sendbox', 'address', 'auto_reply_mails',
    'mail_mutation_jobs', 'outbound_mail_jobs', 'unified_mirror_jobs',
]);

// Normalize SQL: trim and remove trailing semicolon
export const normalizeCustomSql = (sql: string): string => {
    let normalized = sql.trim();
    if (normalized.endsWith(';')) {
        normalized = normalized.slice(0, -1).trim();
    }
    return normalized;
};

// Validate custom SQL cleanup statement
export const validateCustomSql = (sql: string): { valid: boolean; errorType?: SqlValidationError } => {
    if (!sql || !sql.trim()) {
        return { valid: false, errorType: 'empty' };
    }

    const trimmedSql = normalizeCustomSql(sql);

    if (trimmedSql.length > 1000) {
        return { valid: false, errorType: 'too_long' };
    }

    const sqlUpper = trimmedSql.toUpperCase();

    // Only allow DELETE statements against allowlisted tables
    const deleteMatch = sqlUpper.match(/^DELETE\s+FROM\s+([A-Z0-9_]+)\b/);
    if (!deleteMatch || !ALLOWED_CLEANUP_TABLES.has(deleteMatch[1].toLowerCase())) {
        return { valid: false, errorType: 'not_delete' };
    }

    if (trimmedSql.includes(';')) {
        return { valid: false, errorType: 'multiple_statements' };
    }

    if (/--/.test(trimmedSql) || /\/\*/.test(trimmedSql)) {
        return { valid: false, errorType: 'has_comments' };
    }

    return { valid: true };
};
