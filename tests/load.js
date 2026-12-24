'use strict';

// Loads the browser scripts into Node in the order index.html lists them, so
// the tests can never exercise a different set of modules than the page.
// Only js/app needs a real document and is left out.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
global.window = global;
const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const scripts = [...page.matchAll(/<script src="([^"]+)"><\/script>/g)].map((match) => match[1]);
if (!scripts.length) throw new Error('index.html lists no scripts');
scripts.filter((script) => !/^js\/app[./]/.test(script)).forEach((script) => require(path.join(root, script)));
