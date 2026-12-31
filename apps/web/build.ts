import { createHash } from 'node:crypto';
import { readFile, readdir, mkdir, copyFile, writeFile } from 'node:fs/promises';

process.chdir(import.meta.dir);
await mkdir('dist', { recursive: true });
const result = await Bun.build({ entrypoints: ['src/app.ts'], target: 'browser', minify: true });
if (!result.success) throw new AggregateError(result.logs, 'Web build failed');
const paths: string[] = [];
async function emit(name: string, data: string | Blob | Buffer) {
  await Bun.write('dist/' + name, data);
  paths.push(name === 'index.html' ? '/' : '/' + name);
}
const assets = [
  'index.html',
  'garden.svg',
  'mark.svg',
  'manifest.webmanifest',
  'icon-sprout-180.png',
  'icon-sprout-192.png',
  'icon-sprout-512.png',
];
// Older saved pages and iOS ask for the Home Screen icon by these names.
const iconCopies = ['icon-180.png', 'apple-touch-icon.png'];
const outputs = new Set([...assets, ...iconCopies, 'app.js', 'app.css', 'sw.js']);
for (const family of ['Fraunces', 'Inter']) {
  outputs.add(family + '-LICENSE.txt');
  for (const weight of ['400Regular', '600SemiBold']) outputs.add(family + '_' + weight + '.ttf');
}
for (const name of await readdir('dist')) {
  if (!outputs.has(name))
    throw new Error('Unexpected file in web dist. Check before packaging: ' + name);
}
for (const name of assets) await emit(name, Bun.file('public/' + name));
for (const name of iconCopies) await copyFile('public/icon-sprout-180.png', 'dist/' + name);
await emit('app.js', result.outputs[0]);
const css = await Promise.all(
  ['app', 'weather', 'photos', 'backup'].map((name) => readFile('src/' + name + '.css', 'utf8')),
);
await emit('app.css', css.join('\n'));
for (const family of ['Inter', 'Fraunces']) {
  const folder = '../mobile/node_modules/@expo-google-fonts/' + family.toLowerCase();
  await copyFile(folder + '/LICENSE_FONT', 'dist/' + family + '-LICENSE.txt');
  for (const weight of ['400Regular', '600SemiBold']) {
    const name = family + '_' + weight + '.ttf';
    await emit(name, Bun.file(folder + '/' + weight + '/' + name));
  }
}
const sw = await readFile('sw.js', 'utf8');
const hash = createHash('sha256').update(sw);
for (const path of paths.sort())
  hash.update(path).update(await readFile('dist' + (path === '/' ? '/index.html' : path)));
const version = hash.digest('hex').slice(0, 12);
await writeFile(
  'dist/sw.js',
  sw.replace('BUILD_HASH', JSON.stringify(version)).replace('STATIC_FILES', JSON.stringify(paths)),
);
console.log('PlantCare web', version, paths.length, 'offline assets');
