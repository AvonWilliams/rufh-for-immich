// What this process knows about the kept checksum mismatches of each upload. With recovery on, a completing PATCH
// whose checksum does not match keeps the file and answers 460. An empty completing PATCH could then be repeated
// without end, each one a full read of the file inside the upload lock. The service remembers the size the file had
// at its last mismatch: while the file still has that size, nothing was written since, the answer is known, and the
// hash is skipped. The count of kept mismatches survives writes, so the cycle "truncate a byte, append a byte,
// complete" is bounded too: past the limit the upload is removed, as without recovery.
// In memory, per process: each process hashes a given file state at most once, and a restart costs one more hash.
// The map holds one entry per upload that had a mismatch; the entry goes when the upload completes, is cancelled or is
// cleaned up. A fixed cap also bounds entries left behind when cleanup runs in another process.

// The client's recovery ladder needs at most 8 kept mismatches; the limit is twice that. The value is provisional.
export const UPLOAD_MAX_KEPT_MISMATCHES = 16;
export const UPLOAD_MAX_TRACKED_MISMATCHES = 10_000;

type Mismatch = { size?: number; count: number };

export class UploadMismatches {
  private uploads = new Map<string, Mismatch>();

  // the file of the upload, at this size, failed its checksum; returns how many kept mismatches it has had
  record(id: string, size: number): number {
    const previous = this.uploads.get(id);
    const count = (previous?.count ?? 0) + 1;
    if (previous) {
      this.uploads.delete(id);
    } else if (this.uploads.size >= UPLOAD_MAX_TRACKED_MISMATCHES) {
      const oldest = this.uploads.keys().next().value;
      if (oldest) {
        this.uploads.delete(oldest);
      }
    }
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
