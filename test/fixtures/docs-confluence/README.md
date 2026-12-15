Invented responses for the Confluence docs source tests (test/docs-confluence.test.ts), shaped as the
types in the community npm package `confluence.js` 3.3.1 describe (Confluence Cloud REST v2). Community
package only, not verified live: nothing here was recorded from a real site. `ZEBRA-MARKER-7731` stands in
for private text, in titles, bodies, links and the site name; `ZEBRAMARKER7731` is the invented space key.
Tests assert that none of them, nor the invented email, token or page ids, reaches output.
