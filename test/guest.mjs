// A stand-in shell for terminal tests. It echoes keys and records whole lines, and never runs them.
import { writeFileSync } from 'node:fs';

const file = process.argv[2];
const prompt = 'C:\\Trial>';
const commands = [];
let draft = '';
const save = () => writeFileSync(file, JSON.stringify({ draft, commands }));
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdout.write(prompt);
save();
process.stdin.on('data', data => {
  for (const char of data) {
    if (char === '\u0003') process.exit();
    if (char === '\r') {
      commands.push(draft);
      process.stdout.write(`\r\nreceived ${draft}\r\n\r\n${prompt}`);
      draft = '';
    } else if (char === '\b' || char === '\u007f') {
      if (draft) process.stdout.write('\b \b');
      draft = draft.slice(0, -1);
    } else if (char >= ' ') {
      draft += char;
      process.stdout.write(char);
    }
  }
  save();
});
setTimeout(() => process.exit(), 120000).unref();
