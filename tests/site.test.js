'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { describe, test } = require('node:test');
const { JSDOM } = require('jsdom');

const { root } = require('./helpers/load-script');
const { STAMPED, stampFor } = require('../scripts/stamp-site-assets');
const siteRoot = path.join(root, 'site');
const PAGES = ['index.html', 'guide.html', 'faq.html', 'changelog.html', 'privacy.html', '404.html'];
const DEMO_PAGES = ['index.html', 'guide.html'];

function parse(file) {
  return new JSDOM(fs.readFileSync(path.join(siteRoot, file), 'utf8')).window.document;
}

// Every address a page loads or links to, with the attribute it came from.
function references(document) {
  const found = [];
  for (const element of document.querySelectorAll('[href], [src]')) {
    for (const attribute of ['href', 'src']) {
      const value = element.getAttribute(attribute);
      if (value) {
        found.push({ tag: element.tagName.toLowerCase(), rel: element.getAttribute('rel') || '', attribute, value });
      }
    }
  }
  return found;
}

function isExternal(value) {
  return /^(https?:)?\/\//.test(value) || value.startsWith('mailto:');
}

describe('website', () => {
  test('the embedded popup is the shipping popup', () => {
    for (const file of ['popup.js', 'popup.css', 'settings.js']) {
      assert.equal(
        fs.readFileSync(path.join(siteRoot, 'popup', file), 'utf8'),
        fs.readFileSync(path.join(root, 'extension', file), 'utf8'),
        `site/popup/${file} differs from extension/${file}; run npm run site:popup`
      );
    }
    const shipped = fs.readFileSync(path.join(root, 'extension', 'popup.html'), 'utf8');
    const copy = fs.readFileSync(path.join(siteRoot, 'popup', 'popup.html'), 'utf8');
    assert.equal(
      copy.replace('<script src="popup-host.js"></script>\n  ', ''),
      shipped,
      'site/popup/popup.html differs from extension/popup.html; run npm run site:popup'
    );
  });

  test('local links, images, scripts and anchors all exist', () => {
    const ids = new Map(PAGES.map((page) => [page, new Set(
      [...parse(page).querySelectorAll('[id]')].map((element) => element.id)
    )]));

    for (const page of PAGES) {
      for (const { value } of references(parse(page))) {
        if (isExternal(value)) continue;
        const [withoutAnchor, anchor] = value.split('#');
        const address = withoutAnchor.split('?')[0];
        // Pages are linked at clean addresses (/faq serves faq.html), as Cloudflare serves them.
        const relative = address.replace(/^\//, '');
        const target = address === '' ? page
          : [relative || 'index.html', `${relative}.html`].find((name) => fs.existsSync(path.join(siteRoot, name)));
        assert.ok(target, `${page} links to missing ${value}`);
        if (anchor && ids.has(target)) {
          assert.ok(ids.get(target).has(anchor), `${page} links to missing anchor ${value}`);
        }
      }
    }
  });

  test('pages load nothing from other websites', () => {
    for (const page of PAGES) {
      for (const { tag, rel, attribute, value } of references(parse(page))) {
        // canonical and similar <link>s name an address; these make the browser fetch one.
        const fetched = /\b(stylesheet|icon|preload|modulepreload|manifest)\b/.test(rel);
        const loads = attribute === 'src' || (tag === 'link' && fetched);
        if (!loads) continue;
        assert.ok(!isExternal(value), `${page} loads ${value} from another site`);
      }
    }
    const css = fs.readFileSync(path.join(siteRoot, 'styles.css'), 'utf8');
    assert.doesNotMatch(css, /url\(\s*["']?(https?:)?\/\//, 'styles.css loads from another site');
  });

  test('pages that play the demo song credit it', () => {
    for (const page of DEMO_PAGES) {
      const text = parse(page).body.textContent.replace(/\s+/g, ' ');
      assert.match(text, /“Start Again” by Alex Beroza featuring Snowflake & Subliminal \(CC BY 3\.0\)/, page);
      // Whole addresses, compared exactly.
      const links = new Set(references(parse(page)).map(({ value }) => value));
      assert.ok(links.has('https://ccmixter.org/files/AlexBeroza/31670'), `${page} links the source`);
      assert.ok(links.has('https://creativecommons.org/licenses/by/3.0/'), `${page} links the license`);
    }
    assert.ok(fs.existsSync(path.join(siteRoot, 'assets', 'audio', 'start-again-loop.mp3')));
    assert.ok(fs.existsSync(path.join(siteRoot, 'assets', 'audio', 'CREDITS.txt')));
  });

  // Chromium is given the MP3 as it arrives, so the script has to know which
  // part of it is the silence an encoder puts around a song: it would be heard
  // at every loop. The encoder wrote that into the file's first frame.
  test("the demo's script knows where its song starts and ends", () => {
    const song = fs.readFileSync(path.join(siteRoot, 'assets', 'audio', 'start-again-loop.mp3'));
    const info = song.indexOf('Info');
    const frames = song.readUInt32BE(info + 8);
    // Two 12-bit counts of samples that aren't the song: before it and after it.
    const added = song.readUIntBE(info + 141, 3);
    const [before, after] = [added >> 12, added & 0xfff];
    const script = fs.readFileSync(path.join(siteRoot, 'demo-audio.js'), 'utf8');
    const constant = (name) => Number(script.match(new RegExp(`const ${name} = (\\d+)`))[1]);
    assert.equal(constant('LOOP_LEAD_IN'), before);
    assert.equal(constant('LOOP_SECONDS'), (frames * 1152 - before - after) / 44100);
  });

  test('the social preview image matches what the pages declare', () => {
    const png = fs.readFileSync(path.join(siteRoot, 'assets', 'og-card.png'));
    const size = [png.readUInt32BE(16), png.readUInt32BE(20)];
    for (const page of PAGES.filter((name) => name !== '404.html')) {
      const document = parse(page);
      const meta = (property) => Number(document.querySelector(`meta[property="${property}"]`).getAttribute('content'));
      assert.deepEqual([meta('og:image:width'), meta('og:image:height')], size, page);
    }
  });

  test('pages link to clean addresses, not .html files', () => {
    for (const page of PAGES) {
      for (const { value } of references(parse(page))) {
        if (isExternal(value)) continue;
        assert.doesNotMatch(value, /\.html(?:[?#]|$)/, `${page} links to ${value}; Cloudflare would redirect it`);
      }
    }
  });

  test('stylesheets and scripts carry current version stamps', () => {
    for (const page of PAGES) {
      for (const { value } of references(parse(page))) {
        const file = STAMPED.find((name) => value.replace(/^\//, '').split('?')[0] === name);
        if (!file) continue;
        assert.ok(value.endsWith(`?v=${stampFor(file)}`), `${page}: ${value} is out of date; run npm run site:stamp`);
      }
    }
  });

  test('only version-stamped files are cached for good', () => {
    const rules = fs.readFileSync(path.join(siteRoot, '_headers'), 'utf8').split(/\n(?=\/)/);
    for (const rule of rules.filter((block) => block.includes('immutable'))) {
      const file = rule.split('\n')[0].trim().replace(/^\//, '');
      assert.ok(STAMPED.includes(file), `_headers caches ${file} for good, but it has no version stamp`);
    }
  });

  test('the repository README is not published', () => {
    const ignored = fs.readFileSync(path.join(siteRoot, '.assetsignore'), 'utf8').split('\n');
    assert.ok(ignored.includes('README.md'));
  });
});
