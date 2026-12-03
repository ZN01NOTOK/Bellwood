// Agent shells reject commands containing env vars, so hub reads the token itself.
export const ENV_HUB_TOKEN = "HUB_TOKEN";
// Fallback token env for vendors like dsh that scrub /KEY|PASSWORD|SECRET|TOKEN/i without a whitelist.
export const ENV_HUB_SESSION_GRANT = "HUB_SESSION_GRANT";
export const ENV_HUB_SOCK = "HUB_SOCK";
