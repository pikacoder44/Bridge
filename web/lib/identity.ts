// This browser's DTLS certificate (docs/DISCOVERY_AND_TRUST.md): one per browser, kept in
// IndexedDB, so that other devices can recognise it again. The private key cannot be exported.
// Without it every connection gets a throwaway certificate and nothing else changes.

const DATABASE = "bridge-identity";
const STORE = "certificate";
const KEY = "own";
const LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;
/** Replaced this long before it expires, so that it cannot run out under a connection. */
const RENEW_MS = 24 * 60 * 60 * 1000;
/** Storage that hangs must not keep the device from connecting. */
const WAIT_MS = 3000;

let current: RTCCertificate | undefined;
let loading: Promise<void> | undefined;

const usable = (certificate?: RTCCertificate) =>
  !!certificate && certificate.expires > Date.now() + RENEW_MS;

/** The certificate to connect with, once `prepareCertificate` has finished. */
export const currentCertificate = () => (usable(current) ? current : undefined);

/** Loads or makes the certificate. Undefined if there is nothing to wait for; never rejects. */
export function prepareCertificate(): Promise<void> | undefined {
  if (currentCertificate()) return;
  if (typeof RTCPeerConnection === "undefined" || !RTCPeerConnection.generateCertificate) return;
  loading ??= new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      loading = undefined;
      resolve();
    };
    const timer = setTimeout(done, WAIT_MS);
    void load().then(done, done);
  });
  return loading;
}

async function load() {
  const stored = await transact("readonly", (store) => store.get(KEY)).catch(() => undefined);
  if (usable(stored)) return void (current = stored);
  const algorithm = { name: "ECDSA", namedCurve: "P-256", expires: LIFETIME_MS };
  const made = await RTCPeerConnection.generateCertificate(algorithm);
  // Another tab may have stored one meanwhile: transactions run one at a time, so all agree.
  let kept = made;
  try {
    await transact("readwrite", (store) => {
      const found = store.get(KEY);
      found.onsuccess = () => {
        if (usable(found.result)) kept = found.result;
        else store.put(made, KEY);
      };
      return found;
    });
  } catch {
    kept = made; // Not stored: this device is not recognised next time.
  }
  current = kept;
}

/** Deletes the certificate; the next one is a new identity. */
export async function forgetIdentity(): Promise<void> {
  current = undefined;
  let database;
  try {
    database = await open();
  } catch {
    return; // Without storage there is nothing to delete.
  }
  database.close();
  await transact("readwrite", (store) => store.delete(KEY));
}

function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => void request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = request.onblocked = () => reject(request.error);
  });
}

async function transact<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(STORE, mode);
      const request = work(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}
