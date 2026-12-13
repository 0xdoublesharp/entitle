import { site as marketing } from "../packages/shared/site.ts";

// Server links must use the operator's origin, even in transactional email.
export const site = Object.freeze({ name: marketing.name });
