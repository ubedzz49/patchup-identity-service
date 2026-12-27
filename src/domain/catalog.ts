// same ids as case-service's catalog and the web's content file
export const CATEGORIES = [
  "siblings", "parent_child", "husband_wife", "in_laws", "property", "money",
  "family_business", "relatives", "friends", "beliefs", "neighbours", "other",
] as const;
export const RELIGIONS = ["islam", "hinduism", "christianity", "sikhism", "other", "none", "unsaid"] as const;
// religions a scholar can represent
export const SCHOLAR_RELIGIONS = ["islam", "hinduism", "christianity", "sikhism"] as const;
export const LANGUAGES = ["en", "hi", "ur", "bn", "mr", "gu", "pa", "ta", "te", "kn", "ml"] as const;
export const EXPERT_ROLES = ["psychologist", "scholar"] as const;
export const FREE_CASES = 3;
export const MIN_RATE_PAISE = 100;
export const MAX_RATE_PAISE = 2000;
