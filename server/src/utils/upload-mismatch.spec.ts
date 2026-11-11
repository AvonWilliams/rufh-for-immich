import { describe, expect, it } from 'vitest';
import { UPLOAD_MAX_KEPT_MISMATCHES, UploadMismatches } from 'src/utils/upload-mismatch.js';

describe(UploadMismatches.name, () => {
  it('should know nothing about an upload it was not told about', () => {
    const mismatches = new UploadMismatches();
    expect(mismatches.isKnown('upload', 100)).toBe(false);
  });

  it('should know a recorded mismatch at the same size only', () => {
    const mismatches = new UploadMismatches();
    mismatches.record('upload', 100);
    expect(mismatches.isKnown('upload', 100)).toBe(true);
    expect(mismatches.isKnown('upload', 99)).toBe(false);
    expect(mismatches.isKnown('other', 100)).toBe(false);
  });

  it('should count the kept mismatches of an upload across sizes', () => {
    const mismatches = new UploadMismatches();
    expect(mismatches.record('upload', 100)).toBe(1);
    expect(mismatches.record('upload', 90)).toBe(2);
    expect(mismatches.isKnown('upload', 100)).toBe(false);
    expect(mismatches.isKnown('upload', 90)).toBe(true);
    expect(mismatches.record('other', 100)).toBe(1);
  });

  it('should forget the size but keep the count when the file changes', () => {
    const mismatches = new UploadMismatches();
    mismatches.record('upload', 100);
    mismatches.changed('upload');
    expect(mismatches.isKnown('upload', 100)).toBe(false);
    expect(mismatches.record('upload', 100)).toBe(2);
  });

  it('should forget the upload completely when it ends', () => {
    const mismatches = new UploadMismatches();
    mismatches.record('upload', 100);
    mismatches.forget('upload');
    expect(mismatches.isKnown('upload', 100)).toBe(false);
    expect(mismatches.record('upload', 100)).toBe(1);
  });

  it('should allow more kept mismatches than the recovery ladder of the app needs', () => {
    // the app's ladder makes up to 7 rollbacks after the first mismatch: 8 kept mismatches in its exhaustion test
    expect(UPLOAD_MAX_KEPT_MISMATCHES).toBeGreaterThan(8);
  });
});
