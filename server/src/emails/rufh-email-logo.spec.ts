import { EmailRepository, EmailTemplate, type EmailRenderRequest } from 'src/repositories/email.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { automock } from 'test/utils.js';

// Immich's templates load its own logo from immich.app, and a rebase can bring that back.

const baseUrl = 'http://localhost';
const album = { albumName: 'Vacation', albumId: '123', recipientName: 'Jane', baseUrl };
const requests: EmailRenderRequest[] = [
  { template: EmailTemplate.TEST_EMAIL, data: { displayName: 'Jane', baseUrl }, customTemplate: '' },
  { template: EmailTemplate.WELCOME, data: { displayName: 'Jane', username: 'jane', baseUrl }, customTemplate: '' },
  { template: EmailTemplate.ALBUM_INVITE, data: { ...album, senderName: 'John' }, customTemplate: '' },
  { template: EmailTemplate.ALBUM_UPDATE, data: album, customTemplate: '' },
];

describe('the logo in emails', () => {
  it.each(requests)("is the fork's in the $template email", async (request) => {
    // eslint-disable-next-line no-sparse-arrays
    const logger = automock(LoggingRepository, { args: [, { getEnv: () => ({}) }], strict: false });

    const { html } = await new EmailRepository(logger).renderEmail(request);

    expect(html).toContain('<img alt="RUFH for Immich" src="cid:rufh-email-logo"');
    expect(html).not.toContain('avonwilliams.github.io');
    expect(html).not.toContain('immich-logo');
  });

  it('uses an inline image in the browser preview', async () => {
    // eslint-disable-next-line no-sparse-arrays
    const logger = automock(LoggingRepository, { args: [, { getEnv: () => ({}) }], strict: false });

    const { html } = await new EmailRepository(logger).renderEmail({ ...requests[0], preview: true });

    expect(html).toMatch(/src="data:image\/png;base64,[^"]+"/);
  });
});
