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

// RUFH-FIX [step 144]: the iOS `mobile-app` sidecar travels as a JSON array in an sf-string member (issue #69)
const MOBILE_APP_ITEM = {
  key: 'mobile-app',
  value: { iCloudId: 'icloud-1', adjustmentTime: '2025-01-02T00:00:00.000Z' },
};
const startHeadersWith = (members: Record<string, string>) => ({
  ...startHeaders(),
  'x-immich-asset-data': serializeDictionary({
    filename: 'test-image.jpg',
    'device-asset-id': 'rufh',
    'device-id': 'test',
    'file-created-at': '2025-01-02T00:00:00Z',
    'file-modified-at': '2025-01-01T00:00:00Z',
    ...members,
  }),
});
// the same dictionary with a raw non-ASCII byte in the member, which `serializeDictionary` would refuse to produce
const rawNonAsciiHeader =
  'device-asset-id="rufh", device-id="test", filename="test-image.jpg", ' +
  'file-created-at="2025-01-02T00:00:00Z", file-modified-at="2025-01-01T00:00:00Z", ' +
  String.raw`metadata="[{\"key\":\"mobile-app\",\"value\":{\"iCloudId\":\"é\"}}]"`;

describe('StartUploadSchema asset data metadata', () => {
  it('should carry the metadata items as parsed JSON', () => {
    const result = StartUploadDto.schema.safeParse(startHeadersWith({ metadata: JSON.stringify([MOBILE_APP_ITEM]) }));

    expect(result.success).toBe(true);
    expect(result.data?.assetData.metadata).toEqual([MOBILE_APP_ITEM]);
  });

  it('should leave metadata undefined when the member is absent', () => {
    const result = StartUploadDto.schema.safeParse(startHeaders());

    expect(result.success).toBe(true);
    expect(result.data?.assetData.metadata).toBeUndefined();
  });

  it('should reject JSON that does not parse', () => {
    expect(StartUploadDto.schema.safeParse(startHeadersWith({ metadata: '[{"key":' })).success).toBe(false);
  });

  it('should reject a value that is not an array', () => {
    expect(StartUploadDto.schema.safeParse(startHeadersWith({ metadata: '{"key":"mobile-app"}' })).success).toBe(false);
  });

  it('should reject an item that fails the legacy schema', () => {
    expect(
      StartUploadDto.schema.safeParse(startHeadersWith({ metadata: JSON.stringify([{ key: 'mobile-app' }]) })).success,
    ).toBe(false);
    expect(
      StartUploadDto.schema.safeParse(startHeadersWith({ metadata: JSON.stringify([{ key: 1, value: {} }]) })).success,
    ).toBe(false);
  });

  it('should reject more than 50 items', () => {
    const items = Array.from({ length: 51 }, (_, index) => ({ key: `key-${index}`, value: {} }));

    expect(StartUploadDto.schema.safeParse(startHeadersWith({ metadata: JSON.stringify(items) })).success).toBe(false);
  });

  it('should accept exactly 50 items', () => {
    const items = Array.from({ length: 50 }, (_, index) => ({ key: `key-${index}`, value: {} }));

    const result = StartUploadDto.schema.safeParse(startHeadersWith({ metadata: JSON.stringify(items) }));

    expect(result.success).toBe(true);
    expect(result.data?.assetData.metadata).toHaveLength(50);
  });

  it('should reject a member value over 4096 bytes', () => {
    const value = JSON.stringify([{ key: 'k', value: { text: 'x'.repeat(4096) } }]);
    expect(Buffer.byteLength(value)).toBeGreaterThan(4096);

    expect(StartUploadDto.schema.safeParse(startHeadersWith({ metadata: value })).success).toBe(false);
  });

  it('should refuse a raw non-ASCII byte with a validation error, not a throw', () => {
    const result = StartUploadDto.schema.safeParse({ ...startHeaders(), 'x-immich-asset-data': rawNonAsciiHeader });

    expect(result.success).toBe(false);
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
