import { serializeDictionary } from 'structured-headers';
import { ResumeUploadDto, StartUploadDto } from 'src/dtos/asset-upload.dto.js';

// RUFH-FIX [step 98]: the checksum-recovery opt-in is a structured boolean on the completing PATCH only (issue #103)
const RESUME_HEADER = 'x-immich-upload-resume';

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

describe('StartUploadSchema', () => {
  it('should not carry the resume-recover field', () => {
    const result = StartUploadDto.schema.safeParse({ ...startHeaders(), [RESUME_HEADER]: '?1' });

    expect(result.success).toBe(true);
    expect(result.data).not.toHaveProperty('resumeRecover');
  });
});
