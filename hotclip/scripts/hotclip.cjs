const path = require('node:path');
const { createRequire } = require('node:module');

const engine = path.join(__dirname, '..', 'engine');
const load = createRequire(path.join(engine, 'package.json'));
try {
  process.env.TSX_TSCONFIG_PATH = path.join(engine, 'tsconfig.json');
  load('tsx/cjs');
  load('./src/xr-hotclip.ts');
} catch (error) {
  if (error.code === 'MODULE_NOT_FOUND' && /tsx\/cjs/.test(error.message)) {
    console.error('Run npm ci --prefix "' + engine + '" to install the engine dependencies.');
  } else {
    console.error(error);
  }
  process.exitCode = 1;
}
