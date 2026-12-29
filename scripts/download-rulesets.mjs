import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const rulesetsDir = path.join(root, 'rulesets');
const force = process.argv.includes('--force');

const RULESETS = [
  {
    name: 'geoip-cn.srs',
    urls: [
      'https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs',
      'https://cdn.jsdelivr.net/gh/SagerNet/sing-geoip@rule-set/geoip-cn.srs',
    ],
  },
  {
    name: 'geosite-cn.srs',
    urls: [
      'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs',
      'https://cdn.jsdelivr.net/gh/SagerNet/sing-geosite@rule-set/geosite-cn.srs',
    ],
  },
];

fs.mkdirSync(rulesetsDir, { recursive: true });
const curlCmd = process.platform === 'win32' ? 'curl.exe' : 'curl';

for (const item of RULESETS) {
  const dest = path.join(rulesetsDir, item.name);
  if (!force && fs.existsSync(dest) && fs.statSync(dest).size > 1024) {
    console.log(`rulesets/${item.name} already exists (${(fs.statSync(dest).size / 1024).toFixed(1)} KB)`);
    continue;
  }

  let downloaded = false;
  let lastError = '';
  const tmpPath = `${dest}.tmp`;
  for (const url of item.urls) {
    try {
      console.log(`Downloading ${item.name} from ${url}...`);
      execFileSync(curlCmd, ['-fsSL', '--retry', '3', '--retry-delay', '2', '--max-time', '30', '-o', tmpPath, url], {
        stdio: 'inherit',
      });
      if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 1024) {
        fs.renameSync(tmpPath, dest);
        console.log(`Saved rulesets/${item.name} (${(fs.statSync(dest).size / 1024).toFixed(1)} KB)`);
        downloaded = true;
        break;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
    }
  }
  if (!downloaded) {
    throw new Error(`Failed to download ${item.name}: ${lastError}`);
  }
}
