const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

async function main() {
  const [requestPath, answerPath] = process.argv.slice(2);
  if (!requestPath || !answerPath) throw new Error('Usage: node respond.cjs <request.json> <answer.txt>');
  const request = path.resolve(requestPath);
  const id = path.basename(request).match(/^([0-9a-f]{64})\.request\.json$/)?.[1];
  if (!id) throw new Error('Supply a .request.json emitted by hotclip.');
  const content = (await fs.readFile(answerPath, 'utf8')).replace(/^\uFEFF/, '').trim();
  if (!content || Buffer.byteLength(content) > 2 * 1024 * 1024 - 1024) throw new Error('Supply a nonempty, bounded model answer.');
  const output = path.join(path.dirname(request), id + '.response.json');
  const temporary = output + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, JSON.stringify({ content }), { encoding: 'utf8', flag: 'wx' });
    await fs.rename(temporary, output);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
  console.log(output);
}
main().catch((err) => { console.error(err.message); process.exitCode = 1; });
