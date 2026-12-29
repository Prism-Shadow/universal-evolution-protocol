import { mkdir, readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

const action = process.argv[2];
if (process.argv.length !== 3 || !['claim', 'status', 'start', 'recheck'].includes(action)) {
  throw new Error('仅支持 claim、status、start、recheck。');
}
const request = `/uep-request/${action}`;
try { await mkdir(request); } catch (error) { if (error.code !== 'EEXIST') throw error; }
for (let i = 0; i < 600; i++) {
  try {
    const data = JSON.parse(await readFile(`/uep-receipt/${action}.json`, 'utf8'));
    console.log(JSON.stringify(data));
    process.exitCode = data.error ? 1 : 0;
    break;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (i === 599) throw new Error('结果待核对，请通过工作台查单，不要重发。');
    await wait(100);
  }
}
