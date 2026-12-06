// agy 1.5.5 truncates a single rule file past 24,000 bytes.
export const AGY_RULE_FILE_MAX_BYTES = 20_000;
// agy 1.5.5 drops rules past about 60,000 bytes in total, earliest first.
export const AGY_RULE_FILES_MAX = 3;

export const AGY_RULE_TOTAL_BUDGET_BYTES = 60_000;
export const AGY_RULE_SINGLE_BUDGET_BYTES = 24_000;
export const AGY_RULE_WARNING_MAX_FILES = 10;
export const AGY_HANDOVER_MAX_SINGLE_MESSAGE_BYTES = 120 * 1024;
export const AGY_ERROR_STEP_TYPE = 17;
export const AGY_STEP_ERROR_MAX_CHARS = 1_000;
export const AGY_STANDALONE_ERROR_MAX_CHARS = 2_000;
export const AGY_TURN_OUTCOME_DB_TIMEOUT_MS = 500;
export const AGY_EMPTY_MODEL_HANDSHAKE_RETRIES = 2;
export const AGY_EMPTY_MODEL_RETRY_DELAY_MS = 250;
export const AGY_GEMINI_DIR_MAX_ENTRIES = 256;
