// RUFH-FORK-ONLY: kept in the fork, not part of the upstream contribution (issue #83); offered upstream as a question (issue #127).
// RUFH-FIX [step 123]: what this process knows about the kept checksum mismatches of each upload (issue #108).
// With recovery on, a completing PATCH whose checksum does not match keeps the file and answers 460. An empty
// completing PATCH could then be repeated without end, each one a full read of the file inside the upload lock. The
// service remembers the size the file had at its last mismatch: while the file still has that size, nothing was
// written since, the answer is known, and the hash is skipped. The count of kept mismatches survives writes, so the
// cycle "truncate a byte, append a byte, complete" is bounded too: past the limit the upload is removed, as without
// recovery.
// In memory, per process: each process hashes a given file state at most once, and a restart costs one more hash.
// Alternative not taken: a column on `asset_upload` (exact across processes and restarts, but one more migration).
// The map holds one entry per upload that had a mismatch; the entry goes when the upload completes, is cancelled
// or is cleaned up.

// RUFH-FIX [step 123]: the app's recovery ladder needs at most 8 kept mismatches (its exhaustion test); the limit is
// twice that. Provisional, for review (issue #108).
export const UPLOAD_MAX_KEPT_MISMATCHES = 16;

type Mismatch = { size?: number; count: number };

export class UploadMismatches {
  private uploads = new Map<string, Mismatch>();

  // the file of the upload, at this size, failed its checksum; returns how many kept mismatches it has had
  record(id: string, size: number): number {
    const count = (this.uploads.get(id)?.count ?? 0) + 1;
    this.uploads.set(id, { size, count });
    return count;
  }

  // true when the last mismatch of the upload was at exactly this size and nothing was written since
  isKnown(id: string, size: number): boolean {
    return this.uploads.get(id)?.size === size;
  }

  // bytes were written or cut: the next completion must hash again; the count stays
  changed(id: string): void {
    const entry = this.uploads.get(id);
    if (entry) {
      entry.size = undefined;
    }
  }

  // the upload ended (completed, cancelled, cleaned up)
  forget(id: string): void {
    this.uploads.delete(id);
  }
}
