import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadFromFile } from "../src/processing/cookie/manager.js";
import instagram from "../src/processing/services/instagram.js";

const dir = mkdtempSync(join(tmpdir(), 'cobalt-instagram-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const small = 'https://example.invalid/150.jpg';
const large = 'https://example.invalid/1080.jpg';

// what instagram answers now: the api refuses, and pages only have a small picture
const respond = (t, answerQuery) => {
    const queries = [];
    t.mock.method(globalThis, 'fetch', async (input, init) => {
        const { pathname } = new URL(input);
        if (pathname === '/graphql/query') {
            queries.push({ cookie: String(init.headers.cookie), body: init.body });
            // the real one redirects to the home page without the name
            if (!init.headers['x-fb-friendly-name']) return new Response('<html></html>');
            return answerQuery();
        }
        if (pathname.startsWith('/api/v1/users/web_profile_info')) return new Response(null, { status: 429 });
        if (pathname.startsWith('/api/v1/')) return Response.json({ status: 'fail' });
        if (pathname === '/') return new Response('"DTSGInitialData",[],{"token":"fixture-token"}');
        return new Response(`"xig_user_by_username":{"pk":"42","username":"fixture","profile_pic_url":"${small}"}`);
    });
    return queries;
};

test('profile pictures are small without a login', async t => {
    const queries = respond(t);
    assert.equal((await instagram({ profileUsername: 'fixture' })).urls, small);
    assert.equal(queries.length, 0);
});

test('a login gets the large profile picture from the query of the website', async t => {
    const file = join(dir, 'cookies.json');
    writeFileSync(file, JSON.stringify({ instagram: ['sessionid=fixture; csrftoken=csrf'] }));
    await loadFromFile(file);

    const queries = respond(t, () => Response.json({ data: { user: {
        pk: '42', profile_pic_url: small, hd_profile_pic_url_info: { url: large },
    } } }));
    assert.equal((await instagram({ profileUsername: 'fixture' })).urls, large);
    assert.equal(queries.length, 1);
    assert.match(queries[0].cookie, /sessionid=fixture/);
    assert.equal(queries[0].body.get('fb_dtsg'), 'fixture-token');
    assert.equal(JSON.parse(queries[0].body.get('variables')).id, '42');
});

test('the small profile picture is still returned when the query fails', async t => {
    for (const answer of [
        () => Response.json({ errors: [{ message: 'failed' }] }),
        () => new Response('<html>login</html>'),
        () => { throw new TypeError('fetch failed') },
    ]) {
        respond(t, answer);
        assert.equal((await instagram({ profileUsername: 'fixture' })).urls, small);
    }
});
