import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [base, scoreFile, output, preset] = process.argv.slice(2);
if (!base || !scoreFile || !output) throw new Error('Usage: node shell/build.mjs ROOT PROJECTED_SCORE OUTPUT_HTML [--study]');
const read = name => readFileSync(join(base,name),'utf8');
const contents = {
  CSS: read('view/view.css'),
  VIEW: read('view/view.js'),
  SHELL: read('shell/shell.js'),
  DATA: readFileSync(scoreFile,'utf8').trim().replaceAll('<','\\u003c'),
};
const html = read('shell/index.html').replace(/@@([A-Z]+)@@/g,(_,key)=>contents[key]);
writeFileSync(output,preset === '--study' ? html.replace('<html lang="en">', '<html lang="en" data-study="true">') : html);
