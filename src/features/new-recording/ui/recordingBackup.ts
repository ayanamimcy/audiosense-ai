export type Backup = {
  id: string;
  owner: string;
  created: number;
  type: string;
  metadata: Record<string, string>;
};
export type RecordingFile = File & {
  recordingMetadata?: Backup['metadata'];
  backupId?: string;
  interrupted?: boolean;
};

let connection: Promise<IDBDatabase> | undefined;
function database() {
  if (!connection) {
    connection = new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('audiosense-recordings', 1);
      open.onupgradeneeded = () => {
        open.result.createObjectStore('drafts', { keyPath: 'id' }).createIndex('owner', 'owner');
        open.result.createObjectStore('audio');
      };
      open.onsuccess = () => {
        open.result.onversionchange = () => { open.result.close(); connection = undefined; };
        resolve(open.result);
      };
      open.onerror = () => reject(open.error);
    });
    connection.catch(() => { connection = undefined; });
  }
  return connection;
}

async function transaction<T>(mode: IDBTransactionMode, run: (tx: IDBTransaction) => IDBRequest<T>) {
  const db = await database();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(['drafts', 'audio'], mode);
    tx.onabort = () => reject(tx.error);
    try {
      const request = run(tx);
      tx.oncomplete = () => resolve(request.result);
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

const range = (id: string) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);

export function saveChunk(backup: Backup, index: number, blob: Blob) {
  return transaction('readwrite', tx => {
    if (index === 0) tx.objectStore('drafts').add(backup);
    return tx.objectStore('audio').put(blob, [backup.id, index]);
  });
}

export function removeBackup(id: string) {
  return transaction('readwrite', tx => {
    tx.objectStore('drafts').delete(id);
    return tx.objectStore('audio').delete(range(id));
  });
}

export async function listBackups(owner: string): Promise<Backup[]> {
  return transaction('readonly', tx => tx.objectStore('drafts').index('owner').getAll(owner));
}

export function recordingFile(info: Backup, chunks: Blob[], interrupted: boolean, backedUp: boolean): RecordingFile {
  const ext = info.type.includes('mp4') ? 'm4a' : 'webm';
  const file = new File(chunks, `recording-${info.created}.${ext}`, { type: info.type });
  return Object.assign(file, {
    recordingMetadata: info.metadata, interrupted, backupId: backedUp ? info.id : undefined,
  });
}

export async function recoverBackup(info: Backup) {
  const chunks = await transaction('readonly', tx => tx.objectStore('audio').getAll(range(info.id)));
  if (!chunks.length) throw new Error('Recording no longer available');
  return recordingFile(info, chunks, true, true);
}
