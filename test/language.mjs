// Windows live check: run with the Traditional Chinese and US keyboards installed.
// Only the disposable canvas receives physical keys. It never executes commands.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { standalone } from '../dist/assist.js';
import { Driver, LiveWindow } from '../dist/cua.js';
import { device } from '../dist/win32.js';
import { withRemote } from './terminal.mjs';

const chinese = 0x04040404;
const us = 0x04090409;
const parts = ['echo ', 'SkyPilot: abc-123 / XYZ'];

await withRemote('normal', async ({ pid, window, check }) => {
  const signal = AbortSignal.timeout(20000);
  const events = [];
  const controls = standalone((event, {state}) => events.push([event, state]));
  controls.hand.pace = 'fast';
  const driver = new Driver();
  const view = new LiveWindow({ pid, window, driver, auto: controls });
  try {
    await view.connect(signal);
    await controls.lease.take(window, pid, 'keyboard', signal);
    const keyboard = device.keyboard(window);
    assert.ok(keyboard, 'The fixture did not acquire keyboard focus');
    assert.equal(keyboard.english(), us);
    if (keyboard.current() !== chinese) assert.ok(keyboard.select(chinese));
    await delay(250, undefined, { signal });
    assert.equal(keyboard.current(), chinese);
    if (!keyboard.open()) assert.ok(keyboard.setOpen(true));
    await delay(200, undefined, { signal });
    assert.equal(keyboard.open(), true, 'Enable Chinese input for the disposable window');
    const mode = keyboard.conversion();
    assert.notEqual(mode, undefined);
    for (const text of parts) {
      await view.observe(signal);
      await view.assist(signal, { kind: 'type', text });
      assert.equal(keyboard.current(), us);
    }
    const expected = parts.join('');
    assert.equal((await check()).draft, expected);
    await view.observe(signal);
    await view.assist(signal, { kind: 'key', chord: { key: 'enter', hold: [] } });
    await delay(1100, undefined, { signal });
    const { commands } = await check();
    assert.deepEqual(commands, [expected]);
    const image = await view.observe(signal, true);
    controls.lease.end();
    assert.equal(keyboard.current(), chinese);
    assert.equal(keyboard.open(), true);
    assert.equal(keyboard.conversion(), mode);
    assert.deepEqual(events, [['language', 'switched'], ['language', 'restored']]);
    const report = { commands, events, mode, restored: true };
    await mkdir('e2e-report', {recursive:true});
    await writeFile('e2e-report/language.json', JSON.stringify(report, null, 2));
    if (process.argv[2]) {
      assert.equal(image.mimeType, 'image/png');
      await writeFile(process.argv[2], Buffer.from(image.data, 'base64'));
    }
    console.log(report);
  } finally {
    controls.lease.end();
    await view.close();
    await driver.close();
  }
});
