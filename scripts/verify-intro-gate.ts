// Phase 44 D-07/D-04: pins introBodySchema (server-side intro body rules).
//
// DB-free: lib/introGate imports only zod. Run with:
//   DATABASE_URL=postgres://fixture-no-db.invalid:1/none npx tsx scripts/verify-intro-gate.ts
import { introBodySchema, INTRO_MIN_LENGTH, INTRO_MAX_LENGTH } from '../src/lib/introGate';

const TOTAL_CASES = 13;
let passCount = 0;
const failedIds: string[] = [];

function check(id: string, ok: boolean, actual?: unknown): void {
  if (ok) {
    passCount++;
    return;
  }
  failedIds.push(id);
  console.log(`FAIL ${id} actual=${JSON.stringify(actual)}`);
}

const MIN_MSG = 'Introduction must be at least 10 characters.';
const MAX_MSG = 'Introduction must be at most 500 characters.';

function firstError(input: unknown): string | null {
  const r = introBodySchema.safeParse(input);
  return r.success ? null : r.error.errors[0].message;
}

// G1: 9 chars rejected with the exact min message
check('G1', firstError({ content: 'abcdefghi' }) === MIN_MSG, firstError({ content: 'abcdefghi' }));

// G2: exactly 10 accepted
check('G2', introBodySchema.safeParse({ content: 'abcdefghij' }).success, null);

// G3: exactly 500 accepted
check('G3', introBodySchema.safeParse({ content: 'a'.repeat(500) }).success, null);

// G4: 501 rejected with the exact max message
check('G4', firstError({ content: 'a'.repeat(501) }) === MAX_MSG, firstError({ content: 'a'.repeat(501) }));

// G5: padding does not count (9 after trim)
check('G5', !introBodySchema.safeParse({ content: '   abcdefghi   ' }).success, null);

// G6: padded 10 accepted and trimmed
const g6 = introBodySchema.safeParse({ content: '  abcdefghij  ' });
check('G6', g6.success && g6.data.content === 'abcdefghij', g6.success ? g6.data : null);

// G7: whitespace only rejected
check('G7', !introBodySchema.safeParse({ content: ' '.repeat(20) }).success, null);

// G8: missing content rejected
check('G8', !introBodySchema.safeParse({}).success, null);

// G9: non-string content rejected
check('G9', !introBodySchema.safeParse({ content: 123 }).success, null);

// G10: extra keys accepted but stripped (a client cannot smuggle a room)
const g10 = introBodySchema.safeParse({ content: 'abcdefghij', roomId: 'timezone:eastern-time' });
check('G10', g10.success && !('roomId' in g10.data), g10.success ? g10.data : null);

// G11: 5 emoji = 10 UTF-16 units, accepted
check('G11', introBodySchema.safeParse({ content: '\u{1F44B}'.repeat(5) }).success, null);

// G12: 4 emoji + 'a' = 9 UTF-16 units, rejected
check('G12', !introBodySchema.safeParse({ content: '\u{1F44B}'.repeat(4) + 'a' }).success, null);

// G13: constants
check('G13', INTRO_MIN_LENGTH === 10 && INTRO_MAX_LENGTH === 500, { INTRO_MIN_LENGTH, INTRO_MAX_LENGTH });

if (failedIds.length > 0) {
  console.log(`FAIL ${failedIds.length}/${TOTAL_CASES} cases failed: ${failedIds.join(', ')}`);
  process.exit(1);
}

console.log(`INTRO_GATE_OK ${passCount}/${TOTAL_CASES}`);
process.exit(0);
