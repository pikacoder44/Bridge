import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/** Crockford base32: 32 symbols without I, L, O or U. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

// 32 divides 256, so the remainder is unbiased.
const symbols = (count: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(count)), (byte) => ALPHABET[byte % 32]).join("");

/** The number of a room: the first characters of its codes and resume tokens. It finds the object
 *  and is no secret; the rest of a code is. */
export const ROOM = /^[0-9A-HJKMNP-TV-Z]{3}$/;
export const roomNumber = () => symbols(3);

export const CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/;
export const pairingCode = (room: string) => room + symbols(5);

/** 128 random bits as hex. */
export const randomId = () => bytesToHex(crypto.getRandomValues(new Uint8Array(16)));

export const resumeToken = (room: string) => `${room}.${randomId()}`;
/** What is stored in place of a token, so that stored data cannot resume a session. */
export const fingerprint = (token: string) => bytesToHex(sha256(utf8ToBytes(token)));
