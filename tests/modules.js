'use strict';

// The page is plain scripts in a fixed order, so a file can only use what an
// earlier one has defined; anything else is silently undefined until a player
// happens to need it.  Load them one by one and look at every name each file
// takes from a namespace at the moment it is taken.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
global.window = global;
global.document = { querySelector: () => null, querySelectorAll: () => [] };
global.addEventListener = () => {};
const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const scripts = [...page.matchAll(/<script src="([^"]+)"><\/script>/g)].map((match) => match[1]);
const ALIASES = { App: 'CueLab', Render: 'BilliardsRenderer', Physics: 'BilliardsPhysics', Sound: 'BilliardsSound' };

let names = 0;
for (const script of scripts) {
  const source = fs.readFileSync(path.join(root, script), 'utf8');
  for (const [, list, from] of source.matchAll(/^  const \{([^}]*)\} = (App|Render|Physics|Sound|global(?:\.\w+)+);/gm)) {
    const keys = (ALIASES[from] || from.replace(/^global\./, '')).split('.');
    const namespace = keys.reduce((value, key) => value?.[key], global);
    for (const name of list.split(',').map((item) => item.split(':')[0].trim()).filter(Boolean)) {
      assert.notEqual(namespace?.[name], undefined, `${script} takes ${name} from ${from} before anything defines it`);
      names += 1;
    }
  }
  require(path.join(root, script));
}

// Every script in js/ is on the page, and every one on the page exists.
const files = fs.readdirSync(path.join(root, 'js'), { recursive: true }).filter((name) => name.endsWith('.js')).map((name) => `js/${name.split(path.sep).join('/')}`);
assert.deepEqual([...scripts].sort(), files.sort(), 'index.html and js/ disagree');

console.log(`CueLab modules passed (${scripts.length} scripts in order, ${names} shared names).`);
