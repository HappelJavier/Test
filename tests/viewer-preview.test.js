const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../../..');
function documentFor(mobile) {
    const read = name => fs.readFileSync(path.join(root, 'frontend', name), 'utf8');
    let source = fs.readFileSync(path.join(root, 'configWeb/src/ViewerPreview.jsx'), 'utf8');
    source = source.split('export default function ViewerPreview')[0]
        .replace(/^import .*;\r?\n/gm, '').replace('export function', 'function');
    const context = vm.createContext({ desktopHtml: read('overlay.html'), mobileHtml: read('mobile.html'),
        desktopCss: read('style.css'), mobileCss: read('style-mobile.css'), desktopScript: read('overlay.js'),
        mobileScript: read('mobile.js'), clockScript: read('game-clock.js') });
    vm.runInContext(source, context);
    return vm.runInContext(`buildPreviewDocument(${mobile})`, context);
}
for (const mobile of [false, true]) {
    test(`preview ${mobile ? 'mobile' : 'desktop'} reuses assets and contains only isolated inline scripts`, {skip: !fs.existsSync(path.join(root,'configWeb/src/ViewerPreview.jsx')) || !fs.existsSync(path.join(root,'frontend/overlay.js'))}, () => {
        const html = documentFor(mobile);
        assert.ok(!/<script\b[^>]*src=/i.test(html));
        assert.ok(!/<link\b/i.test(html));
        assert.ok(!/@import/.test(html));
        const css = fs.readFileSync(path.join(root, 'frontend', mobile ? 'style-mobile.css' : 'style.css'), 'utf8');
        const firstRule = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@import\s+url\([^)]*\)\s*;/g, '').trim().split('}')[0] + '}';
        const normalizedHtml = html.replace(/\/\*[\s\S]*?\*\//g, '');
        assert.ok(normalizedHtml.includes(firstRule), 'inlining the stylesheet must preserve its first CSS rule');
        assert.ok(html.includes("default-src 'none'"));
        assert.ok(html.includes("event.source !== parent"));
        assert.ok(html.includes('pointer-events: none'));
        assert.ok(html.includes('previewStorage.getItem'));
        const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
        assert.equal(scripts.length, 3);
        for (const script of scripts) assert.doesNotThrow(() => new vm.Script(script[1]));
        assert.ok(!html.includes('localStorage.getItem'));
    });
}
