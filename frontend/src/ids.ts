import { ulid } from 'ulid';

export const PAIR_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';

function pick(rand?: () => number): string {
  if (rand === undefined) {
    const bytes = new Uint8Array(1);
    // Rejection sampling to avoid modulo bias.
    const max = 256 - (256 % PAIR_CODE_ALPHABET.length);
    let value: number;
    do {
      crypto.getRandomValues(bytes);
      value = bytes[0];
    } while (value >= max);
    return PAIR_CODE_ALPHABET[value % PAIR_CODE_ALPHABET.length];
  }
  const index = Math.min(Math.floor(rand() * PAIR_CODE_ALPHABET.length), PAIR_CODE_ALPHABET.length - 1);
  return PAIR_CODE_ALPHABET[index];
}

/** Return a pair code in the form XXXX-XXXX. */
export function newPairCode(rand?: () => number): string {
  const first = Array.from({ length: 4 }, () => pick(rand)).join('');
  const second = Array.from({ length: 4 }, () => pick(rand)).join('');
  return `${first}-${second}`;
}

/**
 * First letter of name, uppercased; two letters if it clashes with partner's
 * prefix; 'P' if the name has no letter.
 */
export function prefixFor(name: string, partnerPrefix?: string): string {
  const letters = name.match(/[A-Za-z]/g);
  if (!letters || letters.length === 0) {
    return 'P';
  }
  if (
    partnerPrefix !== undefined &&
    partnerPrefix.toUpperCase() === letters[0].toUpperCase() &&
    letters.length >= 2
  ) {
    return letters.slice(0, 2).join('').toUpperCase();
  }
  return letters[0].toUpperCase();
}

export function questionId(prefix: string, n: number): string {
  return `${prefix}-Q${n}`;
}

export function newUlid(): string {
  return ulid();
}
