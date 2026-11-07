// Phase 44 (D-07): server-side rules for the Chats intro body.
// Parallel to lib/messageSend.ts; mirrored in tribelife-mobile/constants/intro.ts.
// Length is counted in UTF-16 units after trim (String.length), same as the app.
// Imports only zod so the DB-free fixture (scripts/verify-intro-gate.ts) needs no db/logger/express.
import { z } from 'zod';

export const INTRO_MIN_LENGTH = 10;
export const INTRO_MAX_LENGTH = 500;

// .trim() is declared first so whitespace padding never counts toward the limits.
export const introBodySchema = z.object({
  content: z
    .string({ required_error: 'content is required', invalid_type_error: 'content must be a string' })
    .trim()
    .min(INTRO_MIN_LENGTH, `Introduction must be at least ${INTRO_MIN_LENGTH} characters.`)
    .max(INTRO_MAX_LENGTH, `Introduction must be at most ${INTRO_MAX_LENGTH} characters.`),
});
