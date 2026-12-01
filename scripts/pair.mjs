import { getConfig } from '../src/config.js';
import { parseCliArgs, printPairingInfo } from '../src/cli-helpers.js';

try {
  const { url } = parseCliArgs(['pair', ...process.argv.slice(2)]);
  printPairingInfo({ ...getConfig(), publicUrl: url });
} catch (err) { console.error(err.message); process.exitCode = 1; }
