import { cp, mkdir, rm } from 'node:fs/promises';

await rm('_site', { recursive: true, force: true });
await mkdir('_site', { recursive: true });
await cp('site', '_site', { recursive: true });
await mkdir('_site/images');
for (const image of ['apm-demo.gif', 'package-browser-window.png', 'package-details.png', 'mcp-registry-search.png', 'marketplaces.png']) {
  await cp(`docs/images/${image}`, `_site/images/${image}`);
}
await cp('media/apm.svg', '_site/favicon.svg');
console.log('Built GitHub Pages site in _site/.');
