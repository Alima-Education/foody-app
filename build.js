const fs = require('fs');

fs.rmSync('dist', { recursive: true, force: true });
for (const dir of ['pages', 'css', 'script', 'constant', 'assets']) { // ganti 'pages' bila perlu
  fs.cpSync(dir, `dist/${dir}`, { recursive: true });
}
fs.rmSync('dist/css/input.css', { force: true });