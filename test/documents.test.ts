// File type detection for driver document uploads. Run with: npm test
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EXPIRING_DOCUMENTS, REQUIRED_DOCUMENTS, sniffMime } from '../src/drivers/documents.service';

describe('sniffMime', () => {
  it('recognises photos and PDFs by their first bytes', () => {
    assert.equal(sniffMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), 'image/jpeg');
    assert.equal(sniffMime(Buffer.from('89504e470d0a1a0a0000', 'hex')), 'image/png');
    assert.equal(sniffMime(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
    assert.equal(sniffMime(Buffer.from('%PDF-1.7\n')), 'application/pdf');
  });

  it('refuses anything else, whatever it is called', () => {
    assert.equal(sniffMime(Buffer.from('<html><script>')), null);
    assert.equal(sniffMime(Buffer.from('GIF89a')), null);
    assert.equal(sniffMime(Buffer.alloc(0)), null);
  });
});

describe('document rules', () => {
  it('asks for an expiry date only on documents that have one', () => {
    assert.deepEqual([...EXPIRING_DOCUMENTS].sort(), ['DRIVERS_LICENSE', 'GHANA_CARD', 'INSURANCE', 'ROADWORTHY']);
    assert.ok(REQUIRED_DOCUMENTS.includes('PROFILE_PHOTO') && REQUIRED_DOCUMENTS.length === 6);
  });
});
