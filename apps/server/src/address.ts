import { isAddress } from 'viem';

/**
 * An address typed by a person, checked before it is used as a key in the books: 0x and 40 hex
 * digits, and if it is written with capitals they must match its checksum, so a typo is caught.
 * Returned in lower case, as addresses are stored.
 */
export function requireAddress(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is required`);
  if (!isAddress(value)) {
    throw new Error(`${name} "${value}" is not a valid address (0x and 40 hex digits; capitals, if any, must match the checksum)`);
  }
  return value.toLowerCase();
}
