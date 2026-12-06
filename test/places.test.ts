// Address search: the built-in list, and how Google's answers are read. Run with: npm test
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { PlacesService, normalise } from '../src/maps/places.service';

class FakeRedis {
  store = new Map<string, string>();
  async get(k: string) { return this.store.get(k) ?? null; }
  async set(k: string, v: string) { this.store.set(k, v); return 'OK'; }
}
const OSU = { lat: 5.556, lng: -0.1822 };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.GOOGLE_MAPS_API_KEY;
});

describe('built-in places', () => {
  const svc = new PlacesService(new FakeRedis() as any);

  it('normalises accents, case and punctuation', () => {
    assert.equal(normalise('  Accra-Mall,  Spintex '), 'accra mall spintex');
    assert.equal(normalise('Café'), 'cafe');
  });

  it('finds places by the start of any word, name first', async () => {
    const r = await svc.autocomplete('accra mall', OSU);
    assert.equal(r.source, 'local');
    assert.equal(r.results[0].title, 'Accra Mall');
    assert.ok(r.results[0].distanceM! > 5000);
    assert.equal((await svc.autocomplete('legon')).results[0].title, 'University of Ghana');
    assert.equal((await svc.autocomplete('KIA')).results[0].title, 'Kotoka International Airport');
  });

  it('puts nearer places first among equal matches, and ignores one-letter queries', async () => {
    const r = await svc.autocomplete('market', { lat: 6.69, lng: -1.62 }); // Kumasi
    assert.equal(r.results[0].title, 'Kejetia Market');
    assert.deepEqual((await svc.autocomplete('a')).results, []);
    assert.deepEqual((await svc.autocomplete('zzzz')).results, []);
  });

  it('gives coordinates for a built-in place and names a nearby pin after it', async () => {
    const id = (await svc.autocomplete('makola')).results[0].id;
    const d = await svc.details(id);
    assert.equal(d.address, 'Makola Market, Accra Central');
    assert.ok(Math.abs(d.lat - 5.5495) < 1e-6);
    assert.equal((await svc.reverse({ lat: 5.5496, lng: -0.2086 })).address, 'Near Makola Market, Accra Central');
    assert.match((await svc.reverse({ lat: 5.9, lng: -0.9 })).address, /^Pinned location/);
    await assert.rejects(svc.details('local:9999'));
    await assert.rejects(svc.details('bogus'));
  });
});

describe('Google Places', () => {
  it('reads suggestions and details, sends the key in a header, and caches', async () => {
    process.env.GOOGLE_MAPS_API_KEY = 'test-key';
    const calls: { url: string; init: any }[] = [];
    globalThis.fetch = (async (url: string, init: any) => {
      calls.push({ url, init });
      if (url.endsWith('places:autocomplete')) {
        return new Response(JSON.stringify({ suggestions: [{ placePrediction: {
          placeId: 'ChIJabcdefghij', distanceMeters: 7400,
          structuredFormat: { mainText: { text: 'Accra Mall' }, secondaryText: { text: 'Spintex Road, Accra, Ghana' } },
        } }] }));
      }
      return new Response(JSON.stringify({ displayName: { text: 'Accra Mall' }, formattedAddress: 'Spintex Rd, Accra, Ghana', location: { latitude: 5.62, longitude: -0.17 } }));
    }) as any;
    const svc = new PlacesService(new FakeRedis() as any);
    const r = await svc.autocomplete('accra mall', OSU, 'session-123456');
    assert.deepEqual(r, { source: 'google', results: [{ id: 'g:ChIJabcdefghij', title: 'Accra Mall', subtitle: 'Spintex Road, Accra', distanceM: 7400, source: 'google' }] });
    const sent = JSON.parse(calls[0].init.body);
    assert.equal(calls[0].init.headers['X-Goog-Api-Key'], 'test-key');
    assert.deepEqual(sent.includedRegionCodes, ['gh']);
    assert.equal(sent.sessionToken, 'session-123456');
    assert.ok(!calls[0].url.includes('test-key'));

    await svc.autocomplete('Accra  Mall', OSU);
    assert.equal(calls.length, 1, 'the same search is served from the cache');

    const d = await svc.details('g:ChIJabcdefghij', 'session-123456');
    assert.deepEqual(d, { id: 'g:ChIJabcdefghij', address: 'Accra Mall, Spintex Rd, Accra', lat: 5.62, lng: -0.17 });
    assert.match(calls[1].url, /sessionToken=session-123456/);
  });

  it('falls back to the built-in list when Google fails', async () => {
    process.env.GOOGLE_MAPS_API_KEY = 'test-key';
    globalThis.fetch = (async () => new Response('denied', { status: 403 })) as any;
    const svc = new PlacesService(new FakeRedis() as any);
    (svc as any).log.warn = () => undefined;
    const r = await svc.autocomplete('makola');
    assert.equal(r.source, 'local');
    assert.equal(r.results[0].title, 'Makola Market');
  });
});
