// package.json `overrides` force glob 14.0.6 or newer (GHSA-3g3m-2fjr-6pw4,
// GHSA-qxr8-q827-836c, GHSA-c6wh-w8c3-cv3g) and minimatch 11.0.8 or newer
// (GHSA-g3hv-75wg-m249, GHSA-cf2h-pxjq-68xw, GHSA-c859-jr93-m5j4,
// GHSA-hqmv-qgp3-jx75) into the test and lint tools.
// On 2026-12-22 two more overrides followed. css-what 8.1.0 or newer
// (GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff): css-select
// 4 (renderkid, html-webpack-plugin's error page) and css-select 5 (svgo 3, the
// SVG build) still depend on css-what 6. parse5 8.1.1 or newer
// (GHSA-wp8c-jm64-5g84) for jest-environment-jsdom only: jest-environment-jsdom
// 30.5.2 still depends on jsdom 26, which depends on parse5 7, and jsdom 31
// changes layout and style results that the widget tests check.
// On 2026-11-01 no release of jest (30.5.2), babel-plugin-istanbul (8.0.0),
// ESLint 9 (9.39.5), typescript-eslint (8.72.1) or the React, accessibility and
// import lint plugins depends on these versions. None of these tools ships in
// the widget bundle. These tests call glob and minimatch the way jest and its
// coverage do; scripts/lint-compatibility.test.cjs covers the lint tools.
// Remove an override when every package that uses it depends on a patched
// version (`npm ls glob minimatch`). The release audit fails if an unpatched
// copy comes back.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
// The copy of `name` that `tool` loads.
const requireFrom = (tool, name) => require(require.resolve(name, { paths: [path.dirname(require.resolve(tool))] }));

test('jest finds files with the forced glob', () => {
  // jest-config expands `projects` globs, jest-runtime lists similar files for a
  // module it cannot find, and @jest/reporters expands coverage threshold globs.
  for (const tool of ['jest-config', 'jest-runtime', '@jest/reporters']) {
    const { glob } = requireFrom(tool, 'glob');
    const files = glob.sync(path.join(root, 'scripts', 'release-audit*.cjs'), { windowsPathsNoEscape: true });
    assert.deepEqual(files.map((file) => path.basename(file)).sort(), ['release-audit.cjs', 'release-audit.test.cjs'], tool);
  }
});

test('coverage selects source files with the forced glob and minimatch', () => {
  // babel-jest instruments a file for coverage only when test-exclude selects it.
  const TestExclude = requireFrom('babel-plugin-istanbul', 'test-exclude');
  const exclude = new TestExclude({ cwd: root, include: ['src/**'], exclude: ['**/*.test.*'], extension: ['.ts', '.tsx'] });
  assert.equal(exclude.shouldInstrument(path.join(root, 'src', 'controllers', 'index.ts')), true);
  assert.equal(exclude.shouldInstrument(path.join(root, 'src', 'controllers', 'index.test.ts')), false);
  assert.equal(exclude.shouldInstrument(path.join(root, 'scripts', 'release-audit.cjs')), false);
  assert.ok(exclude.globSync().includes('src/controllers/index.ts'));
});

test('svgo selects elements with the forced css-what', () => {
  // svgo 3 matches CSS selectors through css-select 5, which parses them with css-what.
  const { optimize } = requireFrom('@svgr/plugin-svgo', 'svgo');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:red}</style><rect class="a" width="1" height="1"/></svg>';
  const { data } = optimize(svg, { plugins: [{ name: 'inlineStyles', params: { onlyMatchedOnce: false } }] });
  assert.match(data, /fill:red|fill="red"/);
});

test('the html-webpack-plugin error page selects elements with the forced css-what', () => {
  // renderkid styles the error output through css-select 4, which parses the selectors with css-what.
  const RenderKid = requireFrom('pretty-error', 'renderkid');
  const kid = new RenderKid();
  kid.style({ 'a.b': { display: 'inline', color: 'red' } });
  assert.equal(kid.render('<a class="b">x</a>').includes('x'), true);
});

test('jsdom of the test environment parses HTML with the forced parse5', () => {
  const { JSDOM } = requireFrom('jest-environment-jsdom', 'jsdom');
  const dom = new JSDOM('<!doctype html><p id="x">a<b>b</b></p>');
  assert.equal(dom.window.document.getElementById('x').textContent, 'ab');
});
