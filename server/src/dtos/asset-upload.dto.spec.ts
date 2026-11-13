import { serializeDictionary } from 'structured-headers';
import { GetUploadStatusDto, ResumeUploadDto, StartUploadDto, TruncateUploadDto } from 'src/dtos/asset-upload.dto.js';

// RUFH-FIX [step 98]: the checksum-recovery opt-in is a structured boolean on the completing PATCH only (issue #103)
const RESUME_HEADER = 'x-immich-upload-resume';
// RUFH-FIX [step 143]: the read-only status opt-in on HEAD (issue #102)
const PEEK_HEADER = 'x-rufh-peek';

const resumeHeaders = () => ({
  'content-length': '4',
  'upload-draft-interop-version': '8',
  'content-type': 'application/partial-upload',
  'upload-offset': '0',
  'upload-complete': '?0',
});

const startHeaders = () => ({
  'content-length': '4',
  'upload-draft-interop-version': '8',
  'x-immich-asset-data': serializeDictionary({
    filename: 'test-image.jpg',
    'device-asset-id': 'rufh',
    'device-id': 'test',
    'file-created-at': '2025-01-02T00:00:00Z',
    'file-modified-at': '2025-01-01T00:00:00Z',
  }),
  'repr-digest': `sha=:${Buffer.alloc(20).toString('base64')}:`,
  'upload-complete': '?1',
});

describe('ResumeUploadSchema resume-recover header', () => {
  it('should accept the structured true value', () => {
    const result = ResumeUploadDto.schema.safeParse({ ...resumeHeaders(), [RESUME_HEADER]: '?1' });

    expect(result.success).toBe(true);
    expect(result.data?.resumeRecover).toBe(true);
  });

  it('should accept the structured false value', () => {
    const result = ResumeUploadDto.schema.safeParse({ ...resumeHeaders(), [RESUME_HEADER]: '?0' });

    expect(result.success).toBe(true);
    expect(result.data?.resumeRecover).toBe(false);
  });

  it('should leave the field undefined when the header is absent', () => {
    const result = ResumeUploadDto.schema.safeParse(resumeHeaders());

    expect(result.success).toBe(true);
    expect(result.data?.resumeRecover).toBeUndefined();
  });

  it('should reject a malformed structured boolean', () => {
    const result = ResumeUploadDto.schema.safeParse({ ...resumeHeaders(), [RESUME_HEADER]: 'true' });

    expect(result.success).toBe(false);
  });
});

// RUFH-FIX [step 143]: a client can ask HEAD for a status that does not abort the request in flight (issue #102)
const statusHeaders = () => ({ 'upload-draft-interop-version': '8' });

describe('GetUploadStatusSchema peek header', () => {
  it('should accept the structured true value', () => {
    const result = GetUploadStatusDto.schema.safeParse({ ...statusHeaders(), [PEEK_HEADER]: '?1' });

    expect(result.success).toBe(true);
    expect(result.data?.peek).toBe(true);
  });

  it('should leave the field undefined when the header is absent', () => {
    const result = GetUploadStatusDto.schema.safeParse(statusHeaders());

    expect(result.success).toBe(true);
    expect(result.data?.peek).toBeUndefined();
  });

  it('should reject a value that is not a structured boolean', () => {
    const result = GetUploadStatusDto.schema.safeParse({ ...statusHeaders(), [PEEK_HEADER]: '1' });

    expect(result.success).toBe(false);
  });
});

describe('StartUploadSchema', () => {
  it('should not carry the resume-recover field', () => {
    const result = StartUploadDto.schema.safeParse({ ...startHeaders(), [RESUME_HEADER]: '?1' });

    expect(result.success).toBe(true);
    expect(result.data).not.toHaveProperty('resumeRecover');
  });
});

// RUFH-FIX [step 104]: the truncate route requires both offsets; a missing or non-integer value is a 400 (issue #104)
const truncateHeaders = () => ({ 'upload-offset': '1024', 'x-immich-upload-expected-offset': '2048' });

describe('TruncateUploadSchema', () => {
  it('should parse the target and the expected offsets', () => {
    const result = TruncateUploadDto.schema.safeParse(truncateHeaders());

    expect(result.success).toBe(true);
    expect(result.data).toEqual({ target: 1024, expected: 2048 });
  });

  it('should require the target offset', () => {
    const headers: Record<string, string> = truncateHeaders();
    delete headers['upload-offset'];

    expect(TruncateUploadDto.schema.safeParse(headers).success).toBe(false);
  });

  it('should require the expected offset', () => {
    const headers: Record<string, string> = truncateHeaders();
    delete headers['x-immich-upload-expected-offset'];

    expect(TruncateUploadDto.schema.safeParse(headers).success).toBe(false);
  });

  it('should reject a non-integer offset', () => {
    expect(TruncateUploadDto.schema.safeParse({ ...truncateHeaders(), 'upload-offset': '1.5' }).success).toBe(false);
    const badExpected = { ...truncateHeaders(), 'x-immich-upload-expected-offset': 'abc' };
    expect(TruncateUploadDto.schema.safeParse(badExpected).success).toBe(false);
  });

  // A negative target is syntactically an integer, so it reaches the service, which answers the distinct
  // `target-out-of-range` problem. A negative expected offset is invalid at the edge.
  it('should carry a negative target but reject a negative expected offset', () => {
    const result = TruncateUploadDto.schema.safeParse({ ...truncateHeaders(), 'upload-offset': '-1' });

    expect(result.success).toBe(true);
    expect(result.data?.target).toBe(-1);
    expect(
      TruncateUploadDto.schema.safeParse({ ...truncateHeaders(), 'x-immich-upload-expected-offset': '-1' }).success,
    ).toBe(false);
  });
});
